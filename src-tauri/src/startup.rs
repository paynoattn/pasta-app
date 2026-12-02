//! Open at login and automatic updates (#47).
//!
//! Open at login uses `tauri-plugin-autostart` (a LaunchAgent on macOS, the
//! Run key on Windows, an XDG autostart entry on Linux) and is off until the
//! user turns it on in setup or Settings.
//!
//! Updates use `tauri-plugin-updater` against signed GitHub Releases
//! manifests, but only in builds that have an update key: the release
//! pipeline (#58) sets `PASTA_UPDATER_PUBKEY` (and optionally
//! `PASTA_UPDATER_ENDPOINT`) at build time. Without them the plugin isn't
//! loaded and the Startup & updates page says updates aren't set up.

use std::sync::Mutex;
use std::time::Duration;

use tauri::{AppHandle, Emitter};
#[cfg(not(windows))]
use tauri_plugin_autostart::ManagerExt as _;

use crate::views::StartupView;

/// Where signed update manifests are published (#58).
const DEFAULT_ENDPOINT: &str = "https://github.com/paynoattn/pasta-app/releases/latest/download/latest.json";
/// The Startup & updates page refreshes.
pub const UPDATE_STATUS: &str = "update-status";

#[derive(Debug, Clone, Default)]
struct UpdateState {
    status: Option<String>,
    available: Option<String>,
}

static STATE: Mutex<UpdateState> = Mutex::new(UpdateState { status: None, available: None });

/// The update key built into this binary, if any.
fn pubkey() -> Option<&'static str> {
    option_env!("PASTA_UPDATER_PUBKEY").filter(|key| !key.trim().is_empty())
}

fn endpoint() -> &'static str {
    option_env!("PASTA_UPDATER_ENDPOINT").filter(|url| !url.trim().is_empty()).unwrap_or(DEFAULT_ENDPOINT)
}

pub fn updater_configured() -> bool {
    pubkey().is_some()
}

/// The updater plugin's configuration, for builds that have a key.
pub fn updater_config() -> Option<serde_json::Value> {
    let pubkey = pubkey()?;
    Some(serde_json::json!({
        "pubkey": pubkey,
        "endpoints": [endpoint()],
        // The manifest isn't signed; only accept artifacts signed for the version it names.
        "requireSignedVersion": true,
    }))
}

/// Windows: registry paths for the per-user "Open at login" entry (#47, #57).
#[cfg(windows)]
const WIN_RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(windows)]
const WIN_STARTUP_APPROVED_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
/// `ERROR_FILE_NOT_FOUND` (`HRESULT_FROM_WIN32(2)`).
#[cfg(windows)]
const WIN_FILE_NOT_FOUND: i32 = 0x8007_0002_u32 as i32;

/// Windows: builds the per-user `HKCU\...\Run` manager so elevated sessions never write
/// to `HKLM`, keeping Settings in sync with the per-user NSIS uninstaller (#47, #57).
#[cfg(windows)]
fn windows_auto_launch(app_name: &str) -> Result<auto_launch::AutoLaunch, String> {
    let exe = std::env::current_exe().map_err(|err| err.to_string())?;
    auto_launch::AutoLaunchBuilder::new()
        .set_app_name(app_name)
        .set_app_path(&exe.display().to_string())
        // The default tries HKLM first, so an elevated launch would add a
        // machine-wide entry and leave the per-user one out of sync with uninstall.
        .set_windows_enable_mode(auto_launch::WindowsEnableMode::CurrentUser)
        .build()
        .map_err(|err| err.to_string())
}

/// Windows: checks ONLY `HKCU` (unlike `auto_launch::is_enabled`, which checks `HKLM` too).
#[cfg(windows)]
fn windows_hkcu_is_enabled(app_name: &str) -> Result<bool, String> {
    use windows_registry::CURRENT_USER;

    let registered = match CURRENT_USER.open(WIN_RUN_KEY).and_then(|key| key.get_string(app_name)) {
        Ok(_) => true,
        Err(err) if err.code().0 == WIN_FILE_NOT_FOUND => false,
        Err(err) => return Err(err.to_string()),
    };
    if !registered {
        return Ok(false);
    }
    // Mirrors auto-launch / Task Manager: if StartupApproved has an entry whose last 8 bytes
    // are non-zero, the user disabled the startup entry in Task Manager.
    let approved = match CURRENT_USER.open(WIN_STARTUP_APPROVED_KEY).and_then(|key| key.get_value(app_name)) {
        Ok(value) => value.len() < 8 || value.iter().rev().take(8).all(|&b| b == 0),
        Err(err) if err.code().0 == WIN_FILE_NOT_FOUND => true,
        Err(err) => return Err(err.to_string()),
    };
    Ok(approved)
}

/// Windows: removes ONLY `HKCU\...\Run\<app_name>` (never touches `HKLM`).
#[cfg(windows)]
fn windows_hkcu_disable(app_name: &str) -> Result<(), String> {
    use windows_registry::CURRENT_USER;

    match CURRENT_USER.options().write().open(WIN_RUN_KEY).and_then(|key| key.remove_value(app_name)) {
        Ok(()) => Ok(()),
        Err(err) if err.code().0 == WIN_FILE_NOT_FOUND => Ok(()),
        Err(err) => Err(err.to_string()),
    }
}

pub fn open_at_login(app: &AppHandle) -> bool {
    #[cfg(windows)]
    {
        windows_hkcu_is_enabled(&app.package_info().name).unwrap_or(false)
    }
    #[cfg(not(windows))]
    {
        app.autolaunch().is_enabled().unwrap_or(false)
    }
}

/// Whether this build may own the Open at login entry. A debug build runs from
/// `target/debug` and loads the dev server, so a login entry pointing at it opens
/// windows that can't reach `localhost` (and, on Windows, a console) once the dev
/// server is gone.
const OWNS_LOGIN_ENTRY: bool = !cfg!(debug_assertions);

/// Turning Open at login on is refused in builds that may not own the entry.
fn check_can_change(owns_entry: bool, on: bool) -> Result<(), String> {
    if on && !owns_entry {
        return Err("Open at login only works in an installed build; a development build needs its dev server.".into());
    }
    Ok(())
}

/// The entry is found by the app's name alone and keeps the path of whichever copy
/// of Pasta turned it on, so a release build re-points an enabled entry at itself.
#[cfg(any(windows, test))]
fn should_repoint(owns_entry: bool, enabled: bool) -> bool {
    owns_entry && enabled
}

/// What [`repoint_login_entry`] did, logged by [`log_login_repair`] once logging runs.
#[cfg(windows)]
static LOGIN_REPAIR: Mutex<Option<Result<(), String>>> = Mutex::new(None);

/// Windows: if Open at login is on, point its Run entry at this copy of Pasta, e.g.
/// after a development build turned it on. Called before the single-instance plugin:
/// opening the installed app while login started a stale copy exits there, so a repair
/// in `setup` would never run. Written the way tauri-plugin-autostart writes it (its
/// app name, this exe, no arguments), in the per-user Run key. Not on macOS or Linux, where `enable()` would
/// rewrite an entry the user turned off outside Pasta (an XDG `Hidden=true` file).
#[cfg(windows)]
pub fn repoint_login_entry(app_name: &str) {
    if !OWNS_LOGIN_ENTRY {
        return;
    }
    let repair = || -> Result<bool, String> {
        let enabled = windows_hkcu_is_enabled(app_name)?;
        if !should_repoint(OWNS_LOGIN_ENTRY, enabled) {
            return Ok(false);
        }
        let manager = windows_auto_launch(app_name)?;
        manager.enable().map_err(|err| err.to_string())?;
        Ok(true)
    };
    let outcome = match repair() {
        Ok(false) => return,
        Ok(true) => Ok(()),
        Err(err) => Err(err),
    };
    *LOGIN_REPAIR.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(outcome);
}

/// Logs what [`repoint_login_entry`] did, if anything.
pub fn log_login_repair() {
    #[cfg(windows)]
    match LOGIN_REPAIR.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take() {
        Some(Ok(())) => tracing::info!("pointed Open at login at this copy of Pasta"),
        Some(Err(err)) => tracing::warn!(error = %err, "couldn't point Open at login at this copy of Pasta"),
        None => {}
    }
}

pub fn set_open_at_login(app: &AppHandle, on: bool) -> Result<(), String> {
    check_can_change(OWNS_LOGIN_ENTRY, on)?;
    #[cfg(windows)]
    let result = {
        let app_name = &app.package_info().name;
        if on {
            windows_auto_launch(app_name)
                .and_then(|manager| manager.enable().map_err(|err| err.to_string()))
                .map_err(|err| format!("couldn't change Open at login: {err}"))
        } else {
            windows_hkcu_disable(app_name).map_err(|err| format!("couldn't change Open at login: {err}"))
        }
    };
    #[cfg(not(windows))]
    let result = {
        let manager = app.autolaunch();
        if on { manager.enable() } else { manager.disable() }
            .map_err(|err| format!("couldn't change Open at login: {err}"))
    };
    result?;
    tracing::info!(on, "changed Open at login");
    Ok(())
}

pub fn view(app: &AppHandle, auto_update: bool, check_hours: u32) -> StartupView {
    let state = STATE.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
    StartupView {
        open_at_login: open_at_login(app),
        auto_update,
        check_hours,
        updater_configured: updater_configured(),
        update_status: state
            .status
            .or_else(|| (!updater_configured()).then(|| "Updates aren't set up for this build yet.".to_owned())),
        available_version: state.available,
    }
}

fn set_state(app: &AppHandle, status: String, available: Option<String>) {
    *STATE.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = UpdateState { status: Some(status), available };
    let _ = app.emit(UPDATE_STATUS, ());
}

/// Checks for an update now; with `install`, downloads and installs it.
pub async fn check(app: &AppHandle, install: bool) -> Result<Option<String>, String> {
    if !updater_configured() {
        return Err("Updates aren't set up for this build yet.".into());
    }
    {
        use tauri_plugin_updater::UpdaterExt as _;
        let updater = app.updater().map_err(|err| err.to_string())?;
        let update = match updater.check().await {
            Ok(update) => update,
            Err(err) => {
                let message = format!("Couldn't check for updates: {err}");
                set_state(app, message.clone(), None);
                return Err(message);
            }
        };
        let Some(update) = update else {
            set_state(app, "Pasta is up to date.".into(), None);
            return Ok(None);
        };
        let version = update.version.clone();
        tracing::info!(%version, install, "an update is available");
        if !install {
            set_state(app, format!("Pasta {version} is available."), Some(version.clone()));
            return Ok(Some(version));
        }
        set_state(app, format!("Downloading Pasta {version}…"), Some(version.clone()));
        match update.download_and_install(|_, _| {}, || {}).await {
            Ok(()) => {
                set_state(app, format!("Pasta {version} is installed; it starts next time."), None);
                Ok(Some(version))
            }
            Err(err) => {
                let message = format!("Couldn't install Pasta {version}: {err}");
                set_state(app, message.clone(), Some(version));
                Err(message)
            }
        }
    }
}

/// Checks every `check_hours` (read fresh each time) in the background.
pub fn spawn_checks(app: AppHandle, prefs: impl Fn() -> (bool, u32) + Send + 'static) {
    if !updater_configured() {
        return;
    }
    tauri::async_runtime::spawn(async move {
        // Not right at login, when the network may not be up yet.
        tokio::time::sleep(Duration::from_secs(120)).await;
        loop {
            let (automatic, hours) = prefs();
            let _ = check(&app, automatic).await;
            tokio::time::sleep(Duration::from_secs(u64::from(hours.clamp(1, 24 * 7)) * 3600)).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_every_change_in_a_build_that_owns_the_entry() {
        assert_eq!(check_can_change(true, true), Ok(()));
        assert_eq!(check_can_change(true, false), Ok(()));
    }

    #[test]
    fn refuses_only_turning_on_in_a_build_that_does_not_own_the_entry() {
        let err = check_can_change(false, true).unwrap_err();
        assert!(err.contains("only works in an installed build"), "unexpected message: {err}");
        // Turning off is allowed anywhere: the entry may exist from an older install.
        assert_eq!(check_can_change(false, false), Ok(()));
    }

    #[test]
    fn repoints_only_an_enabled_entry_in_a_build_that_owns_it() {
        assert!(should_repoint(true, true));
        assert!(!should_repoint(true, false));
        assert!(!should_repoint(false, true));
        assert!(!should_repoint(false, false));
    }
}
