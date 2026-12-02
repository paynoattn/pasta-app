//! "Copy diagnostics" for bug reports (#18).
//!
//! Reports end up in public issues, so this lists versions, states and counts
//! but no device names, tailnet addresses, node ids or clipboard content.

use std::fmt::Write;
use std::path::Path;

use pasta_core::clipboard::ClipboardStatus;
use pasta_core::config::Config;
use pasta_core::device::{DeviceInfo, UnixMillis};
use pasta_net::discovery::TailnetState;
use pasta_net::network::{NetStatus, PeerSnapshot};
use pasta_net::trust::ChainStatus;

use crate::runtime::Runtime;

pub fn report(runtime: &Runtime) -> String {
    let config = runtime.config.get();
    let status = runtime.net_status();
    let peers = runtime.peers();
    let clipboard = runtime.clipboard_status();
    let chain = runtime.chain_status();
    format_report(ReportInput {
        config: &config,
        device: &runtime.device,
        status: &status,
        peers: &peers,
        clipboard: &clipboard,
        chain: &chain,
        history_len: cfg!(target_os = "macos").then(|| runtime.history_len()),
        store_path: runtime.config.path(),
        log_dir: &runtime.log_dir,
        now: UnixMillis::now().0,
    })
}

pub(crate) struct ReportInput<'a> {
    pub config: &'a Config,
    pub device: &'a DeviceInfo,
    pub status: &'a NetStatus,
    pub peers: &'a [PeerSnapshot],
    pub clipboard: &'a ClipboardStatus,
    pub chain: &'a ChainStatus,
    pub history_len: Option<usize>,
    pub store_path: &'a Path,
    pub log_dir: &'a Path,
    pub now: u64,
}

pub(crate) fn format_report(input: ReportInput<'_>) -> String {
    let ReportInput { config, device, status, peers, clipboard, chain, history_len, store_path, log_dir, now } = input;

    let mut out = String::new();
    let _ = writeln!(out, "Pasta {} · protocol v{}", device.app_version, pasta_core::PROTOCOL_VERSION);
    let _ = writeln!(out, "OS: {} {} ({})", device.os, device.os_version, std::env::consts::ARCH);
    let _ =
        writeln!(out, "Device: {} · mode {:?} · port {}", short_id(&device.id.to_string()), config.mode, config.port);
    let tailnet = match &status.tailnet {
        TailnetState::Starting => "starting".to_owned(),
        TailnetState::Running => "running".to_owned(),
        TailnetState::NotRunning(state) => format!("not running ({state})"),
        // Error text can include user-local CLI paths (e.g. TailscaleError::Unusable).
        TailnetState::Unavailable(_) => "unavailable".to_owned(),
    };
    let _ = writeln!(out, "Tailscale: {tailnet}");
    let _ = writeln!(out, "Listening on: {} address(es)", status.listening.len());
    for error in &status.listen_errors {
        // "port N is already in use on <ip>": keep the port, drop the address.
        let _ = writeln!(out, "  listen error: {}", error.split(" on ").next().unwrap_or(error));
    }
    let history = match clipboard.history_enabled {
        Some(true) => "on",
        Some(false) => "OFF",
        None => "n/a",
    };
    let _ = writeln!(out, "Clipboard history: {history}");
    if let Some(reason) = &clipboard.unsupported {
        let _ = writeln!(out, "Clipboard: {reason}");
    }
    let chain = match &chain.chain {
        None => "none".to_owned(),
        Some(summary) if !summary.approved => "joined, waiting for approval".to_owned(),
        Some(summary) => format!("member · {} members · {} pending", summary.members.len(), summary.pending.len()),
    };
    let _ = writeln!(out, "Sync chain: {chain}");
    let connected = peers.iter().filter(|peer| peer.connected).count();
    let _ = writeln!(out, "Peers: {} known, {connected} connected", peers.len());
    for peer in peers {
        let state = match (peer.connected, peer.latency) {
            (true, Some(latency)) => format!("connected, {} ms", latency.as_millis()),
            (true, None) => "connected".to_owned(),
            (false, _) => format!("offline, last seen {}", ago(now.saturating_sub(peer.last_seen.0))),
        };
        let _ = writeln!(
            out,
            "  {} {} ({:?}): {state}",
            short_id(&peer.device_id.to_string()),
            safe_os(&peer.os),
            peer.trust
        );
    }
    if let Some(history_len) = history_len {
        let _ = writeln!(out, "History items: {history_len}");
    }
    let _ = writeln!(out, "Store: {}", home_relative(store_path));
    let _ = writeln!(out, "Logs: {}", home_relative(log_dir));
    out
}

fn short_id(id: &str) -> &str {
    id.get(..8).unwrap_or(id)
}

/// Keeps only known OS names so free-form peer-supplied `hello.os` strings cannot leak text.
fn safe_os(os: &str) -> &'static str {
    match os {
        "macos" => "macos",
        "windows" => "windows",
        "linux" => "linux",
        _ => "other",
    }
}

fn ago(millis: u64) -> String {
    let secs = millis / 1000;
    match secs {
        0..60 => format!("{secs}s ago"),
        60..3600 => format!("{}m ago", secs / 60),
        3600..86400 => format!("{}h ago", secs / 3600),
        _ => format!("{}d ago", secs / 86400),
    }
}

/// Replaces the home directory (which contains the user name) with `~`, or omits paths outside it.
fn home_relative(path: &Path) -> String {
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"));
    match home.and_then(|home| path.strip_prefix(home).ok().map(Path::to_path_buf)) {
        Some(rest) if !rest.components().any(|c| matches!(c, std::path::Component::ParentDir)) => {
            format!("~{}{}", std::path::MAIN_SEPARATOR, rest.display())
        }
        _ => "(outside home)".to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pasta_core::device::DeviceId;

    #[test]
    fn formats_ages() {
        assert_eq!(ago(5_000), "5s ago");
        assert_eq!(ago(120_000), "2m ago");
        assert_eq!(ago(7_200_000), "2h ago");
        assert_eq!(ago(172_800_000), "2d ago");
    }

    #[test]
    fn hides_the_home_directory() {
        let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).unwrap();
        let path = Path::new(&home).join("logs");
        assert_eq!(home_relative(&path), format!("~{}logs", std::path::MAIN_SEPARATOR));
    }

    // Values that must never show up in a report that is pasted into a public issue.
    const LOCAL_NAME: &str = "Secret-Laptop-Local";
    const PEER_NAME: &str = "Secret-Peer-Desktop";
    const PEER_NODE_ID: &str = "nPeerNodeSecret123";
    const PENDING_NAME: &str = "Secret-Pending-Phone";
    const PENDING_NODE_NAME: &str = "secret-pending-node.tailnet-secret.ts.net";
    const PENDING_NODE_ID: &str = "nPendingNodeSecret456";
    const MEMBER_NAME: &str = "Secret-Member-Mac";
    const MEMBER_NODE_ID: &str = "nMemberNodeSecret789";
    const LOCAL_IP: &str = "100.101.102.103";
    const PEER_IP: &str = "100.64.65.66";

    fn uuid_device(last: u8) -> DeviceId {
        DeviceId(uuid::Uuid::from_bytes([
            0xde, 0xad, 0xbe, 0xef, 0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0, 0, 0, 0, 0, last,
        ]))
    }

    fn member(device_id: DeviceId, name: &str, node_id: &str) -> pasta_core::chain::MemberRecord {
        pasta_core::chain::MemberRecord {
            device_id,
            device_key: pasta_core::wire::Bytes([7; 32]),
            name: name.to_owned(),
            os: "macos".to_owned(),
            node_id: node_id.to_owned(),
            added_at: UnixMillis(1),
            approved_by: device_id,
            signature: pasta_core::wire::Bytes([9; 64]),
        }
    }

    struct Fixture {
        config: Config,
        device: DeviceInfo,
        status: NetStatus,
        peers: Vec<PeerSnapshot>,
        clipboard: ClipboardStatus,
        chain: ChainStatus,
        store_path: std::path::PathBuf,
        log_dir: std::path::PathBuf,
        home: std::ffi::OsString,
        chain_id: pasta_crypto::ChainId,
    }

    fn fixture() -> Fixture {
        let me = uuid_device(1);
        let peer = uuid_device(2);
        let pending = uuid_device(3);
        let mut config = Config::new(me);
        config.device_name = Some(LOCAL_NAME.to_owned());
        let device = DeviceInfo {
            id: me,
            name: LOCAL_NAME.to_owned(),
            os: "windows".to_owned(),
            os_version: "11".to_owned(),
            app_version: "1.2.3".to_owned(),
        };
        let status = NetStatus {
            tailnet: TailnetState::Running,
            listening: vec![format!("{LOCAL_IP}:47820").parse().unwrap()],
            listen_errors: vec![format!("port 47820 is already in use on {LOCAL_IP}")],
        };
        let peers = vec![PeerSnapshot {
            device_id: peer,
            name: PEER_NAME.to_owned(),
            os: "macos".to_owned(),
            node_id: PEER_NODE_ID.to_owned(),
            connected: true,
            latency: Some(std::time::Duration::from_millis(12)),
            last_seen: UnixMillis(0),
            trust: pasta_net::trust::PeerTrust::Member,
            settings: None,
            address: Some(PEER_IP.parse().unwrap()),
        }];
        let chain_id = pasta_crypto::ChainId([0xAB; 16]);
        let chain = ChainStatus {
            chain: Some(pasta_net::trust::ChainSummary {
                id: chain_id,
                approved: true,
                members: vec![member(me, LOCAL_NAME, "nLocalNodeSecret000"), member(peer, MEMBER_NAME, MEMBER_NODE_ID)],
                pending: vec![pasta_net::trust::PendingDevice {
                    device_id: pending,
                    name: PENDING_NAME.to_owned(),
                    os: "linux".to_owned(),
                    device_key: pasta_core::wire::Bytes([5; 32]),
                    node_id: PENDING_NODE_ID.to_owned(),
                    node_name: PENDING_NODE_NAME.to_owned(),
                    was_removed: false,
                }],
            }),
        };
        let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).unwrap();
        let store_path = Path::new(&home).join("pasta-secret-user-dir").join("pasta.db");
        let log_dir = Path::new(&home).join("pasta-secret-user-dir").join("logs");
        let clipboard = ClipboardStatus { history_enabled: Some(true), cloud_sync: Some(false), unsupported: None };
        Fixture { config, device, status, peers, clipboard, chain, store_path, log_dir, home, chain_id }
    }

    fn render(f: &Fixture) -> String {
        format_report(ReportInput {
            config: &f.config,
            device: &f.device,
            status: &f.status,
            peers: &f.peers,
            clipboard: &f.clipboard,
            chain: &f.chain,
            history_len: Some(42),
            store_path: &f.store_path,
            log_dir: &f.log_dir,
            now: 120_000,
        })
    }

    /// Security Model item 7: reports are pasted into public issues.
    #[test]
    fn report_leaks_no_identifying_details() {
        let f = fixture();
        let report = render(&f);

        let home = f.home.to_string_lossy().into_owned();
        let forbidden = [
            LOCAL_NAME,
            PEER_NAME,
            PEER_NODE_ID,
            PENDING_NAME,
            PENDING_NODE_NAME,
            PENDING_NODE_ID,
            MEMBER_NAME,
            MEMBER_NODE_ID,
            "nLocalNodeSecret000",
            "tailnet-secret",
            LOCAL_IP,
            PEER_IP,
            "100.101",
            home.as_str(),
        ];
        for needle in forbidden {
            assert!(!report.contains(needle), "report leaked {needle:?}:\n{report}");
        }
        // The full device ids (UUIDs) stay out too: only the first 8 characters appear.
        for id in [uuid_device(1), uuid_device(2), uuid_device(3)] {
            assert!(!report.contains(&id.to_string()), "report leaked a full device id:\n{report}");
        }
        // Chain id, in any of its renderings.
        let chain_id = f.chain_id;
        assert!(!report.contains(&chain_id.fingerprint()), "report leaked the chain fingerprint:\n{report}");
        assert!(!report.contains(&chain_id.to_hex()), "report leaked the chain id:\n{report}");
        assert!(!report.to_lowercase().contains("abab-"), "report leaked the chain id:\n{report}");
    }

    #[test]
    fn report_keeps_the_redacted_summary_lines() {
        let f = fixture();
        let report = render(&f);

        assert!(report.contains("Pasta 1.2.3 · protocol v"), "{report}");
        assert!(report.contains("OS: windows 11 ("), "{report}");
        assert!(report.contains("Device: deadbeef · mode Both · port 47820"), "{report}");
        assert!(report.contains("Tailscale: running"), "{report}");
        assert!(report.contains("Listening on: 1 address(es)"), "{report}");
        // The port is kept, the address after " on " is dropped.
        assert!(report.contains("  listen error: port 47820 is already in use\n"), "{report}");
        assert!(report.contains("Clipboard history: on"), "{report}");
        assert!(report.contains("Sync chain: member · 2 members · 1 pending"), "{report}");
        assert!(report.contains("Peers: 1 known, 1 connected"), "{report}");
        assert!(report.contains("  deadbeef macos (Member): connected, 12 ms"), "{report}");
        assert!(report.contains("History items: 42"), "{report}");
        let sep = std::path::MAIN_SEPARATOR;
        assert!(report.contains(&format!("Store: ~{sep}pasta-secret-user-dir{sep}pasta.db")), "{report}");
        assert!(report.contains(&format!("Logs: ~{sep}pasta-secret-user-dir{sep}logs")), "{report}");
    }

    #[test]
    fn offline_and_waiting_states_stay_redacted() {
        let mut f = fixture();
        f.peers[0].connected = false;
        f.peers[0].latency = None;
        f.peers[0].last_seen = UnixMillis(0);
        f.status.tailnet = TailnetState::NotRunning("NeedsLogin".to_owned());
        f.chain.chain.as_mut().unwrap().approved = false;
        let report = render(&f);

        assert!(report.contains("Tailscale: not running (NeedsLogin)"), "{report}");
        assert!(report.contains("Sync chain: joined, waiting for approval"), "{report}");
        assert!(report.contains("Peers: 1 known, 0 connected"), "{report}");
        assert!(report.contains("offline, last seen 2m ago"), "{report}");
        for needle in [PEER_NAME, PEER_NODE_ID, PEER_IP, LOCAL_NAME, PENDING_NAME] {
            assert!(!report.contains(needle), "report leaked {needle:?}:\n{report}");
        }
    }

    #[test]
    fn unavailable_tailnet_does_not_leak_local_paths() {
        let mut f = fixture();
        f.status.tailnet = TailnetState::Unavailable(r"C:\Users\secretuser\bin\tailscale.exe: failed".to_owned());
        let report = render(&f);

        assert!(report.contains("Tailscale: unavailable\n"), "{report}");
        for needle in ["secretuser", r"C:\Users", "tailscale.exe", "failed"] {
            assert!(!report.contains(needle), "report leaked {needle:?}:\n{report}");
        }
    }

    #[test]
    fn unexpected_peer_os_renders_as_other() {
        let mut f = fixture();
        f.peers[0].os = "my-secret-laptop-os".to_owned();
        let report = render(&f);

        assert!(report.contains("  deadbeef other (Member): connected, 12 ms"), "{report}");
        assert!(!report.contains("my-secret-laptop-os"), "report leaked the peer os:\n{report}");
    }

    #[test]
    fn known_peer_os_renders_verbatim() {
        for os in ["macos", "windows", "linux"] {
            let mut f = fixture();
            f.peers[0].os = os.to_owned();
            let report = render(&f);
            assert!(report.contains(&format!("  deadbeef {os} (Member): connected, 12 ms")), "{report}");
        }
    }

    #[test]
    fn paths_outside_home_are_omitted() {
        let mut f = fixture();
        let outside =
            if cfg!(windows) { r"Z:\secret-outside\store\pasta.db" } else { "/zz-secret-outside/store/pasta.db" };
        let outside_logs = if cfg!(windows) { r"Z:\secret-outside\logs" } else { "/zz-secret-outside/logs" };
        f.store_path = std::path::PathBuf::from(outside);
        f.log_dir = std::path::PathBuf::from(outside_logs);
        let report = render(&f);

        assert!(report.contains("Store: (outside home)\n"), "{report}");
        assert!(report.contains("Logs: (outside home)\n"), "{report}");
        for needle in ["secret-outside", outside, outside_logs] {
            assert!(!report.contains(needle), "report leaked {needle:?}:\n{report}");
        }
    }

    #[test]
    fn parent_dir_escape_from_home_is_outside_home() {
        let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).unwrap();
        let path = Path::new(&home).join("..").join("private-data").join("pasta.db");
        let rendered = home_relative(&path);
        assert_eq!(rendered, "(outside home)");
        assert!(!rendered.contains("private-data"), "leaked: {rendered}");
    }

    #[test]
    fn no_chain_reports_none() {
        let mut f = fixture();
        f.chain.chain = None;
        let report = render(&f);
        assert!(report.contains("Sync chain: none"), "{report}");
    }
}
