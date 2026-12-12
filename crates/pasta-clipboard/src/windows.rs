//! Windows adapter: watch with `WM_CLIPBOARDUPDATE` (#12), write into Win+V
//! history with WinRT (#14). See ADR 0004.
//!
//! Images (#61, ADR 0018): a copy without text is read as an image, from the
//! registered `PNG` format if the app offered one, otherwise from `CF_DIB`
//! converted to PNG. Images are written as a WinRT bitmap plus `PNG`.
//!
//! Everything runs on one STA thread that owns a message-only window. WinRT's
//! `Clipboard` must be used from an STA, and the clipboard owner window it
//! creates must keep pumping messages, or other apps that empty the
//! clipboard would hang waiting for it. Writes and other requests reach the
//! thread as jobs plus a posted wake-up message.

use std::cell::{Cell, RefCell};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, RwLock};
use std::thread::{self, sleep};
use std::time::{Duration, Instant};

use pasta_core::clip::{ContentHash, Flavors, SourceApp};
use pasta_core::clipboard::{
    AdapterOptions, ClipboardAdapter, ClipboardError, ClipboardStatus, CopySink, LocalCopy, Watch, WriteKind,
    WriteReceipt,
};
use uuid::Uuid;
use windows::ApplicationModel::DataTransfer::{
    Clipboard, ClipboardContentOptions, ClipboardHistoryItem, ClipboardHistoryItemsResultStatus, DataPackage,
    HtmlFormatHelper, StandardDataFormats,
};
use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream, RandomAccessStreamReference};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HGLOBAL, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::DataExchange::{
    AddClipboardFormatListener, CloseClipboard, GetClipboardData, GetClipboardOwner, GetClipboardSequenceNumber,
    IsClipboardFormatAvailable, OpenClipboard, RegisterClipboardFormatW, RemoveClipboardFormatListener,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};
use windows::Win32::System::Ole::{CF_DIB, CF_UNICODETEXT};
use windows::Win32::System::Registry::{HKEY_CURRENT_USER, RRF_RT_REG_DWORD, RegGetValueW};
use windows::Win32::System::Threading::{
    GetCurrentProcessId, OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};
use windows::Win32::System::WinRT::{RO_INIT_SINGLETHREADED, RoInitialize, RoUninitialize};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, EnumWindows, GetForegroundWindow, GetMessageW,
    GetWindowTextLengthW, GetWindowThreadProcessId, HWND_MESSAGE, IsWindowVisible, MSG, PM_REMOVE, PeekMessageW,
    PostMessageW, PostQuitMessage, RegisterClassExW, TranslateMessage, WINDOW_EX_STYLE, WINDOW_STYLE, WM_APP,
    WM_CLIPBOARDUPDATE, WNDCLASSEXW,
};
use windows::core::BOOL;
use windows::core::{HSTRING, PCWSTR, PWSTR, w};

use crate::cf_html;
use crate::sensitive::is_password_manager_exe;

const WM_JOB: u32 = WM_APP + 1;
const WM_STOP: u32 = WM_APP + 2;
/// `CLIPBRD_E_CANT_OPEN`: another process holds the clipboard (ADR 0004).
const CLIPBRD_E_CANT_OPEN: i32 = 0x800401D0_u32 as i32;
const JOB_TIMEOUT: Duration = Duration::from_secs(10);
/// How long to look for a written item in Win+V history (it appears after ~240 ms).
const HISTORY_LOOKUP: Duration = Duration::from_millis(1500);
/// Image data bigger than this isn't read at all: an uncompressed 8K screen is about 130 MiB.
const MAX_IMAGE_READ: usize = 256 * 1024 * 1024;

type Sink = Arc<dyn Fn(LocalCopy) + Send + Sync>;
type Options = Arc<RwLock<AdapterOptions>>;

fn read_options(options: &Options) -> AdapterOptions {
    options.read().unwrap_or_else(std::sync::PoisonError::into_inner).clone()
}

enum Job {
    Write { item_id: Uuid, flavors: Flavors, kind: WriteKind, reply: Sender<Result<WriteReceipt, ClipboardError>> },
    Expire { receipt: WriteReceipt, reply: Sender<Result<(), ClipboardError>> },
    Status { reply: Sender<ClipboardStatus> },
}

pub struct WindowsClipboard {
    jobs: Mutex<Sender<Job>>,
    /// The thread's window, as an integer because `HWND` isn't `Send`.
    hwnd: isize,
    sink: Arc<Mutex<Option<Sink>>>,
    options: Options,
    thread: Mutex<Option<thread::JoinHandle<()>>>,
}

impl WindowsClipboard {
    pub fn new() -> Result<Self, ClipboardError> {
        let (jobs_tx, jobs_rx) = mpsc::channel();
        let (ready_tx, ready_rx) = mpsc::channel();
        let sink: Arc<Mutex<Option<Sink>>> = Arc::default();
        let options = Options::default();
        let thread_sink = Arc::clone(&sink);
        let thread_options = Arc::clone(&options);
        let thread = thread::Builder::new()
            .name("pasta-clipboard".into())
            .spawn(move || run_thread(jobs_rx, thread_sink, thread_options, ready_tx))
            .map_err(|err| ClipboardError::Os(err.to_string()))?;
        let hwnd = ready_rx.recv().map_err(|_| ClipboardError::Stopped)??;
        Ok(Self { jobs: Mutex::new(jobs_tx), hwnd, sink, options, thread: Mutex::new(Some(thread)) })
    }

    fn request<T>(&self, job: impl FnOnce(Sender<T>) -> Job) -> Result<T, ClipboardError> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.jobs
            .lock()
            .map_err(|_| ClipboardError::Stopped)?
            .send(job(reply_tx))
            .map_err(|_| ClipboardError::Stopped)?;
        // SAFETY: `self.hwnd` is the message-only window owned by the live STA thread;
        // `PostMessageW` is thread-safe and `WM_JOB` carries no pointer payload.
        unsafe { PostMessageW(Some(hwnd(self.hwnd)), WM_JOB, WPARAM(0), LPARAM(0)) }
            .map_err(|err| ClipboardError::Os(err.message()))?;
        reply_rx.recv_timeout(JOB_TIMEOUT).map_err(|_| ClipboardError::Os("clipboard thread did not answer".into()))
    }
}

impl Drop for WindowsClipboard {
    fn drop(&mut self) {
        // SAFETY: `PostMessageW` is thread-safe and safely fails if the window already closed.
        let _ = unsafe { PostMessageW(Some(hwnd(self.hwnd)), WM_STOP, WPARAM(0), LPARAM(0)) };
        if let Some(thread) = self.thread.lock().ok().and_then(|mut thread| thread.take()) {
            let _ = thread.join();
        }
    }
}

impl ClipboardAdapter for WindowsClipboard {
    fn watch(&self, sink: CopySink) -> Result<Watch, ClipboardError> {
        *self.sink.lock().map_err(|_| ClipboardError::Stopped)? = Some(Arc::from(sink));
        let slot = Arc::clone(&self.sink);
        Ok(Watch::new(move || {
            if let Ok(mut sink) = slot.lock() {
                *sink = None;
            }
        }))
    }

    fn write(&self, item_id: Uuid, flavors: &Flavors) -> Result<WriteReceipt, ClipboardError> {
        let flavors = flavors.clone();
        self.request(|reply| Job::Write { item_id, flavors, kind: WriteKind::Normal, reply })?
    }

    fn write_concealed(&self, item_id: Uuid, flavors: &Flavors) -> Result<WriteReceipt, ClipboardError> {
        let flavors = flavors.clone();
        self.request(|reply| Job::Write { item_id, flavors, kind: WriteKind::Concealed, reply })?
    }

    fn configure(&self, options: &AdapterOptions) {
        *self.options.write().unwrap_or_else(std::sync::PoisonError::into_inner) = options.clone();
    }

    fn expire(&self, receipt: &WriteReceipt) -> Result<(), ClipboardError> {
        let receipt = receipt.clone();
        self.request(|reply| Job::Expire { receipt, reply })?
    }

    fn status(&self) -> ClipboardStatus {
        self.request(|reply| Job::Status { reply }).unwrap_or_default()
    }

    fn supports_images(&self) -> bool {
        true
    }
}

fn hwnd(raw: isize) -> HWND {
    HWND(raw as *mut _)
}

/// Clipboard formats registered by name.
struct Formats {
    html: u32,
    /// `PNG`, offered by browsers, Office and the Snipping Tool.
    png: u32,
    exclude: u32,
    can_include_in_history: u32,
    can_upload_to_cloud: u32,
}

impl Formats {
    fn register() -> Self {
        let register = |name: PCWSTR| {
            // SAFETY: Every caller passes a null-terminated UTF-16 `w!(...)` literal.
            unsafe { RegisterClipboardFormatW(name) }
        };
        Self {
            html: register(w!("HTML Format")),
            png: register(w!("PNG")),
            exclude: register(w!("ExcludeClipboardContentFromMonitorProcessing")),
            can_include_in_history: register(w!("CanIncludeInClipboardHistory")),
            can_upload_to_cloud: register(w!("CanUploadToCloudClipboard")),
        }
    }
}

/// State owned by the clipboard thread.
struct ThreadState {
    hwnd: HWND,
    jobs: Receiver<Job>,
    sink: Arc<Mutex<Option<Sink>>>,
    options: Options,
    formats: Formats,
    own_pid: u32,
}

thread_local! {
    static STATE: RefCell<Option<ThreadState>> = const { RefCell::new(None) };
    /// A clipboard change seen while a job held the state; handled when it finishes.
    static MISSED_UPDATE: Cell<bool> = const { Cell::new(false) };
}

fn run_thread(
    jobs: Receiver<Job>,
    sink: Arc<Mutex<Option<Sink>>>,
    options: Options,
    ready: Sender<Result<isize, ClipboardError>>,
) {
    // SAFETY: Called once at STA thread startup; paired with cleanup before the thread exits.
    let window = unsafe { create_window() };
    let hwnd = match window {
        Ok(hwnd) => hwnd,
        Err(err) => {
            let _ = ready.send(Err(ClipboardError::Os(err.message())));
            return;
        }
    };
    let formats = Formats::register();
    // SAFETY: `GetCurrentProcessId` takes no pointers and is always safe to call.
    let own_pid = unsafe { GetCurrentProcessId() };
    STATE.with(|state| *state.borrow_mut() = Some(ThreadState { hwnd, jobs, sink, options, formats, own_pid }));
    let _ = ready.send(Ok(hwnd.0 as isize));

    let mut msg = MSG::default();
    // SAFETY: `msg` is a valid stack-allocated `MSG`; called on the STA thread owning `hwnd`.
    while unsafe { GetMessageW(&mut msg, None, 0, 0) }.as_bool() {
        // SAFETY: `msg` was just populated by `GetMessageW` on this thread.
        unsafe {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
    // SAFETY: `hwnd` was created and registered by `create_window` on this thread, and
    // `RoInitialize` succeeded before entering the message loop.
    unsafe {
        let _ = RemoveClipboardFormatListener(hwnd);
        let _ = DestroyWindow(hwnd);
        RoUninitialize();
    }
    STATE.with(|state| state.borrow_mut().take());
    tracing::debug!("clipboard thread stopped");
}

unsafe fn create_window() -> windows::core::Result<HWND> {
    // SAFETY: Initializes WinRT STA, registers a static window class with `window_proc`,
    // creates a message-only window with valid UTF-16 literals, and subscribes to clipboard
    // updates on the current thread.
    unsafe {
        RoInitialize(RO_INIT_SINGLETHREADED)?;
        let instance = GetModuleHandleW(None)?;
        let class_name = w!("PastaClipboardWindow");
        let class = WNDCLASSEXW {
            cbSize: size_of::<WNDCLASSEXW>() as u32,
            lpfnWndProc: Some(window_proc),
            hInstance: instance.into(),
            lpszClassName: class_name,
            ..Default::default()
        };
        // Registering twice (a second adapter in one process) fails harmlessly.
        RegisterClassExW(&class);
        let hwnd = CreateWindowExW(
            WINDOW_EX_STYLE(0),
            class_name,
            w!("Pasta clipboard"),
            WINDOW_STYLE(0),
            0,
            0,
            0,
            0,
            Some(HWND_MESSAGE),
            None,
            Some(instance.into()),
            None,
        )?;
        AddClipboardFormatListener(hwnd)?;
        Ok(hwnd)
    }
}

unsafe extern "system" fn window_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_CLIPBOARDUPDATE => {
            if !with_state(on_clipboard_update) {
                MISSED_UPDATE.with(|missed| missed.set(true));
            }
            LRESULT(0)
        }
        WM_JOB => {
            with_state(run_jobs);
            LRESULT(0)
        }
        WM_STOP => {
            // SAFETY: Called on the STA thread owning the message loop to exit `GetMessageW`.
            unsafe { PostQuitMessage(0) };
            LRESULT(0)
        }
        // SAFETY: Forwards unhandled messages to Windows with the original `window_proc` args.
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}

/// Runs `f` on the thread state unless a job is already using it (jobs pump
/// messages while they wait, so this is re-entered). Returns `false` if it
/// didn't run; the running job picks up whatever arrived meanwhile.
fn with_state(f: fn(&mut ThreadState)) -> bool {
    STATE.with(|cell| {
        let Ok(mut guard) = cell.try_borrow_mut() else { return false };
        if let Some(state) = guard.as_mut() {
            f(state);
        }
        true
    })
}

fn run_jobs(state: &mut ThreadState) {
    while let Ok(job) = state.jobs.try_recv() {
        match job {
            Job::Write { item_id, flavors, kind, reply } => {
                let add_to_history = read_options(&state.options).add_to_history;
                let _ = reply.send(write(item_id, &flavors, kind, add_to_history));
            }
            Job::Expire { receipt, reply } => {
                let _ = reply.send(expire(&receipt));
            }
            Job::Status { reply } => {
                let history_enabled = Clipboard::IsHistoryEnabled().ok();
                let _ = reply.send(ClipboardStatus { history_enabled, cloud_sync: cloud_sync(), unsupported: None });
            }
        }
    }
    if MISSED_UPDATE.with(|missed| missed.replace(false)) {
        on_clipboard_update(state);
    }
}

fn on_clipboard_update(state: &mut ThreadState) {
    let Some(sink) = state.sink.lock().ok().and_then(|sink| sink.clone()) else { return };
    // SAFETY: `GetClipboardOwner` takes no pointers and returns an opaque window handle or error.
    let owner_pid = unsafe { GetClipboardOwner() }.ok().filter(|owner| !owner.is_invalid()).map(window_pid);
    if owner_pid == Some(state.own_pid) {
        return; // Pasta's own write
    }
    // Copies with no owner window (rare) are attributed to the foreground app.
    let source_pid = owner_pid.or_else(|| {
        // SAFETY: `GetForegroundWindow` takes no pointers and returns an opaque window handle.
        Some(window_pid(unsafe { GetForegroundWindow() }))
    });
    let source = source_pid.and_then(process_source_app);
    let options = read_options(&state.options);
    if let Some(app) = &source {
        if options.skip_sensitive && is_password_manager_exe(&app.id) {
            tracing::debug!(app = %app.id, "skipped a copy from a password manager");
            return;
        }
        if options.excluded_apps.iter().any(|id| id.eq_ignore_ascii_case(&app.id)) {
            tracing::debug!(app = %app.id, "skipped a copy from an excluded app");
            return;
        }
    }
    match read_clipboard(state, &options) {
        Ok(Some(flavors)) => sink(LocalCopy { flavors, source_app: source }),
        Ok(None) => {}
        Err(err) => tracing::warn!(error = %err, "couldn't read the clipboard"),
    }
}

/// Apps with a visible, titled top-level window, except Pasta.
pub(crate) fn running_apps() -> Vec<SourceApp> {
    unsafe extern "system" fn collect(hwnd: HWND, pids: LPARAM) -> BOOL {
        // SAFETY: `pids` is the Vec passed to EnumWindows below, alive for the call.
        let pids = unsafe { &mut *(pids.0 as *mut Vec<u32>) };
        // SAFETY: `hwnd` is a window handle supplied by `EnumWindows`.
        let visible = unsafe { IsWindowVisible(hwnd) }.as_bool();
        // SAFETY: `hwnd` is a window handle supplied by `EnumWindows`.
        if visible && unsafe { GetWindowTextLengthW(hwnd) } > 0 {
            let pid = window_pid(hwnd);
            if !pids.contains(&pid) {
                pids.push(pid);
            }
        }
        BOOL(1)
    }
    let mut pids: Vec<u32> = Vec::new();
    // SAFETY: `EnumWindows` invokes `collect` synchronously before returning, so `&raw mut pids`
    // stays valid and exclusively accessed for the entire call.
    let _ = unsafe { EnumWindows(Some(collect), LPARAM(&raw mut pids as isize)) };
    // SAFETY: `GetCurrentProcessId` takes no pointers and is always safe to call.
    let own = unsafe { GetCurrentProcessId() };
    pids.into_iter().filter(|pid| *pid != own).filter_map(process_source_app).collect()
}

fn window_pid(hwnd: HWND) -> u32 {
    let mut pid = 0;
    // SAFETY: `pid` is a valid stack-allocated `u32` out-parameter.
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    pid
}

/// Executable name and path stem of a process, e.g. `notepad.exe` / `notepad`.
fn process_source_app(pid: u32) -> Option<SourceApp> {
    if pid == 0 {
        return None;
    }
    // SAFETY: `OpenProcess` returns a handle closed on every path via `CloseHandle`;
    // `buffer` has length `len` (1024 UTF-16 units) and `QueryFullProcessImageNameW` updates
    // `len` to the number of code units written (excluding NUL) on success.
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buffer = [0u16; 1024];
        let mut len = buffer.len() as u32;
        let result = QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, PWSTR(buffer.as_mut_ptr()), &mut len);
        let _ = CloseHandle(process);
        result.ok()?;
        let path = String::from_utf16_lossy(&buffer[..len as usize]);
        let exe = path.rsplit(['\\', '/']).next()?.to_owned();
        let name = exe.strip_suffix(".exe").or_else(|| exe.strip_suffix(".EXE")).unwrap_or(&exe).to_owned();
        Some(SourceApp { name, id: exe })
    }
}

/// Reads text, HTML and RTF unless the item is marked sensitive; a copy
/// without text is read as an image. `Ok(None)` for items that are sensitive
/// or have neither.
fn read_clipboard(state: &ThreadState, options: &AdapterOptions) -> Result<Option<Flavors>, ClipboardError> {
    let skip_sensitive = options.skip_sensitive;
    open_clipboard(state.hwnd)?;
    let result = (|| {
        let formats = &state.formats;
        let available = |format: u32| {
            // SAFETY: `IsClipboardFormatAvailable` takes only a format id while the clipboard is open.
            unsafe { IsClipboardFormatAvailable(format) }.is_ok()
        };
        if skip_sensitive && available(formats.exclude) {
            tracing::debug!("skipped a copy marked ExcludeClipboardContentFromMonitorProcessing");
            return Ok(None);
        }
        for (format, name) in [
            (formats.can_include_in_history, "CanIncludeInClipboardHistory"),
            (formats.can_upload_to_cloud, "CanUploadToCloudClipboard"),
        ] {
            if skip_sensitive
                && available(format)
                && read_bytes(format).is_some_and(|bytes| bytes.iter().take(4).all(|&b| b == 0))
            {
                tracing::debug!(format = name, "skipped a copy marked as not for history");
                return Ok(None);
            }
        }
        let plain = read_bytes(u32::from(CF_UNICODETEXT.0)).map(|bytes| utf16_text(&bytes)).unwrap_or_default();
        if plain.is_empty() {
            // Office and others also offer pictures of copied text; only a copy without text is an image.
            return Ok(if options.images { read_image(formats.png, available).map(Flavors::image) } else { None });
        }
        let html =
            if available(formats.html) { read_bytes(formats.html).and_then(|b| cf_html::parse(&b)) } else { None };
        // SAFETY: `w!("Rich Text Format")` is a valid null-terminated UTF-16 literal.
        let rtf_format = unsafe { RegisterClipboardFormatW(w!("Rich Text Format")) };
        let rtf = if available(rtf_format) {
            read_bytes(rtf_format)
                .map(|bytes| String::from_utf8_lossy(bytes.split(|&b| b == 0).next().unwrap_or_default()).into_owned())
        } else {
            None
        };
        Ok(Some(Flavors { plain, html, rtf, png: None }))
    })();
    // SAFETY: Paired with `open_clipboard(state.hwnd)?` above.
    let _ = unsafe { CloseClipboard() };
    result
}

/// The copied image as PNG: the app's own PNG if it offered one, else the
/// DIB converted. Called while the clipboard is open.
fn read_image(png_format: u32, available: impl Fn(u32) -> bool) -> Option<Vec<u8>> {
    if available(png_format)
        && let Some(png) = read_bytes_max(png_format, MAX_IMAGE_READ)
        && pasta_core::image::png_dimensions(&png).is_some()
    {
        return Some(png);
    }
    let dib_format = u32::from(CF_DIB.0);
    if !available(dib_format) {
        return None;
    }
    let mut dib = read_bytes_max(dib_format, MAX_IMAGE_READ)?;
    let png = crate::dib::to_png(&dib);
    zeroize::Zeroize::zeroize(&mut dib);
    if png.is_none() {
        tracing::debug!("couldn't convert a copied bitmap to PNG");
    }
    png
}

/// The clipboard is a shared lock; another app may hold it for a moment.
fn open_clipboard(hwnd: HWND) -> Result<(), ClipboardError> {
    for attempt in 0..10u64 {
        // SAFETY: `hwnd` is the valid message-only window on this STA thread.
        if unsafe { OpenClipboard(Some(hwnd)) }.is_ok() {
            return Ok(());
        }
        sleep(Duration::from_millis(10 * (attempt + 1)));
    }
    Err(ClipboardError::Busy)
}

/// Copies one format's data while the clipboard is open.
fn read_bytes(format: u32) -> Option<Vec<u8>> {
    read_bytes_max(format, usize::MAX)
}

/// Like [`read_bytes`], for data no bigger than `max`.
fn read_bytes_max(format: u32, max: usize) -> Option<Vec<u8>> {
    // SAFETY: Called only while the current thread holds the clipboard open via `open_clipboard`.
    // `GetClipboardData` returns a clipboard-owned `HGLOBAL` whose locked region has length
    // `GlobalSize(global)`; we check for null before creating the slice and unlock before returning.
    unsafe {
        let handle: HANDLE = GetClipboardData(format).ok()?;
        let global = HGLOBAL(handle.0);
        let size = GlobalSize(global);
        if size > max {
            return None;
        }
        let data = GlobalLock(global).cast::<u8>();
        if data.is_null() {
            return None;
        }
        let bytes = std::slice::from_raw_parts(data, size).to_vec();
        let _ = GlobalUnlock(global);
        Some(bytes)
    }
}

fn utf16_text(bytes: &[u8]) -> String {
    let units: Vec<u16> =
        bytes.as_chunks::<2>().0.iter().map(|pair| u16::from_le_bytes(*pair)).take_while(|&u| u != 0).collect();
    String::from_utf16_lossy(&units)
}

fn os_error(err: &windows::core::Error) -> ClipboardError {
    if err.code().0 == CLIPBRD_E_CANT_OPEN { ClipboardError::Busy } else { ClipboardError::Os(err.message()) }
}

/// Retries a WinRT clipboard call that fails while another process holds the clipboard.
fn retry<T>(mut call: impl FnMut() -> windows::core::Result<T>) -> Result<T, ClipboardError> {
    let mut attempt = 0;
    loop {
        match call() {
            Ok(value) => return Ok(value),
            Err(err) if err.code().0 == CLIPBRD_E_CANT_OPEN && attempt < 20 => {
                attempt += 1;
                pump_for(Duration::from_millis(50));
            }
            Err(err) => return Err(os_error(&err)),
        }
    }
}

/// Keeps the window responsive while a job waits.
fn pump_for(duration: Duration) {
    let until = Instant::now() + duration;
    while Instant::now() < until {
        let mut msg = MSG::default();
        // SAFETY: `msg` is a valid stack-allocated `MSG`; called on the STA thread.
        while unsafe { PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE) }.as_bool() {
            // SAFETY: `msg` was just retrieved by `PeekMessageW` on this thread.
            unsafe {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
        sleep(Duration::from_millis(10));
    }
}

/// Whether "Sync across your devices" is on (`HKCU\Software\Microsoft\Clipboard\EnableCloudClipboard`).
fn cloud_sync() -> Option<bool> {
    let mut value: u32 = 0;
    let mut size = size_of::<u32>() as u32;
    // SAFETY: `value` is a stack-allocated `u32` of size `size`, and `RRF_RT_REG_DWORD`
    // ensures `RegGetValueW` writes at most 4 bytes into it.
    let result = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            w!("Software\\Microsoft\\Clipboard"),
            w!("EnableCloudClipboard"),
            RRF_RT_REG_DWORD,
            None,
            Some((&raw mut value).cast()),
            Some(&mut size),
        )
    };
    // A missing value means the user never turned it on.
    Some(result.is_ok() && value != 0)
}

fn write(
    item_id: Uuid,
    flavors: &Flavors,
    kind: WriteKind,
    add_to_history: bool,
) -> Result<WriteReceipt, ClipboardError> {
    let concealed = kind == WriteKind::Concealed;
    let package = DataPackage::new().map_err(|err| os_error(&err))?;
    if !flavors.plain.is_empty() || flavors.png.is_none() {
        package.SetText(&HSTRING::from(flavors.plain.as_str())).map_err(|err| os_error(&err))?;
    }
    if let Some(png) = flavors.png.as_ref().filter(|_| !concealed) {
        set_image(&package, &png.0).map_err(|err| os_error(&err))?;
    }
    if let Some(html) = flavors.html.as_ref().filter(|_| !concealed) {
        // RTF isn't written: Win+V history drops it (ADR 0004).
        let wrapped =
            HtmlFormatHelper::CreateHtmlFormat(&HSTRING::from(html.as_str())).map_err(|err| os_error(&err))?;
        package.SetHtmlFormat(&wrapped).map_err(|err| os_error(&err))?;
    }
    let tracked = add_to_history && !concealed && Clipboard::IsHistoryEnabled().unwrap_or(false);
    // Entries already in Win+V, so an older copy of the same text isn't taken for this one.
    let before: Vec<String> = if tracked { history_ids() } else { Vec::new() };
    let options = ClipboardContentOptions::new().map_err(|err| os_error(&err))?;
    // Concealed writes (the chain words, #46) never go into Win+V.
    options.SetIsAllowedInHistory(add_to_history && !concealed).map_err(|err| os_error(&err))?;
    // Windows' own cloud clipboard shouldn't sync it a second time.
    options.SetIsRoamable(false).map_err(|err| os_error(&err))?;
    retry(|| Clipboard::SetContentWithOptions(&package, &options))?;
    retry(Clipboard::Flush)?;
    // SAFETY: `GetClipboardSequenceNumber` takes no pointers and is always safe to call.
    let sequence = unsafe { GetClipboardSequenceNumber() };
    let change_count = Some(i64::from(sequence));

    let history_id = if tracked {
        let wanted = if flavors.png.is_some() { Wanted::Image(sequence) } else { Wanted::Text(flavors.content_hash()) };
        let found = find_in_history(&wanted, &before);
        if found.is_none() {
            tracing::debug!(item = %item_id, "written item not found in Win+V history");
        }
        found
    } else {
        None
    };
    Ok(WriteReceipt { item_id, history_id, change_count })
}

/// Offers `png` as a bitmap (Windows makes `CF_DIB` from it, and Win+V
/// shows it) and as `PNG` for apps that keep transparency.
fn set_image(package: &DataPackage, png: &[u8]) -> windows::core::Result<()> {
    let stream = InMemoryRandomAccessStream::new()?;
    let writer = DataWriter::CreateDataWriter(&stream)?;
    writer.WriteBytes(png)?;
    writer.StoreAsync()?.join()?;
    writer.FlushAsync()?.join()?;
    writer.DetachStream()?;
    stream.Seek(0)?;
    package.SetBitmap(&RandomAccessStreamReference::CreateFromStream(&stream)?)?;
    package.SetData(&HSTRING::from("PNG"), &stream.CloneStream()?)?;
    Ok(())
}

/// What a written item looks like in Win+V history.
enum Wanted {
    /// Text with this hash.
    Text(ContentHash),
    /// The newest bitmap, while the clipboard's sequence number is still this
    /// one: Win+V re-encodes images, so their bytes can't be compared, and a
    /// bitmap the user copies meanwhile must not be taken for Pasta's.
    Image(u32),
}

fn history_items() -> Vec<ClipboardHistoryItem> {
    let result = Clipboard::GetHistoryItemsAsync().and_then(|operation| operation.join());
    match result {
        Ok(result) if result.Status().ok() == Some(ClipboardHistoryItemsResultStatus::Success) => {
            result.Items().map(|items| items.into_iter().collect()).unwrap_or_default()
        }
        _ => Vec::new(),
    }
}

fn history_ids() -> Vec<String> {
    history_items().into_iter().take(25).filter_map(|item| item.Id().ok().map(|id| id.to_string())).collect()
}

/// Id of the history entry Pasta's write created: the newest one whose text has
/// the wanted hash (or that holds a bitmap, for images) and that wasn't there
/// `before` (ADR 0004: track by id). Expiry deletes by this id, so an older
/// entry with the same text must not be picked. If Win+V only moved an
/// existing entry up, that entry is the one.
fn find_in_history(wanted: &Wanted, before: &[String]) -> Option<String> {
    let started = Instant::now();
    let format = match wanted {
        Wanted::Text(_) => StandardDataFormats::Text().ok()?,
        Wanted::Image(_) => StandardDataFormats::Bitmap().ok()?,
    };
    let mut existing = None;
    while started.elapsed() < HISTORY_LOOKUP {
        if !wanted.still_current() {
            return None;
        }
        for (index, item) in history_items().into_iter().take(3).enumerate() {
            let Ok(content) = item.Content() else { continue };
            if !content.Contains(&format).unwrap_or(false) {
                continue;
            }
            if let Wanted::Text(hash) = wanted {
                let Ok(text) = content.GetTextAsync().and_then(|operation| operation.join()) else { continue };
                if Flavors::plain(text.to_string()).content_hash() != *hash {
                    continue;
                }
            }
            let Some(id) = item.Id().ok().map(|id| id.to_string()) else { continue };
            if !before.contains(&id) {
                // Checked again: a copy made while the history was read may be this entry.
                return wanted.still_current().then_some(id);
            }
            // Win+V may move an older entry with the same text to the top instead of
            // adding one: accept it only once it's on top and wasn't before.
            if index == 0 && before.first() != Some(&id) {
                existing.get_or_insert(id);
            }
        }
        pump_for(Duration::from_millis(100));
    }
    existing.filter(|_| wanted.still_current())
}

impl Wanted {
    /// False once something else was copied after an image write.
    fn still_current(&self) -> bool {
        match self {
            Wanted::Text(_) => true,
            // SAFETY: `GetClipboardSequenceNumber` takes no pointers and is always safe to call.
            Wanted::Image(sequence) => *sequence == unsafe { GetClipboardSequenceNumber() },
        }
    }
}

fn expire(receipt: &WriteReceipt) -> Result<(), ClipboardError> {
    // SAFETY: `GetClipboardSequenceNumber` takes no pointers and is always safe to call.
    if receipt.change_count == Some(i64::from(unsafe { GetClipboardSequenceNumber() })) {
        retry(Clipboard::Clear)?;
    }
    if let Some(id) = &receipt.history_id
        && let Some(item) =
            history_items().into_iter().find(|item| item.Id().is_ok_and(|item_id| item_id == id.as_str()))
    {
        Clipboard::DeleteItemFromHistory(&item).map_err(|err| os_error(&err))?;
    }
    Ok(())
}
