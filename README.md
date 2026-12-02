# Pasta

Copy on one machine, paste on another. Pasta syncs copied text between your macOS, Windows, and KDE
Plasma machines over [Tailscale](https://tailscale.com), straight into each OS's own clipboard
history, and gives macOS a Paste-style clipboard panel (`⇧⌘V`).

## Highlights

- **End-to-end encrypted sync chain:** Devices join with 24 recovery words and require explicit
  approval (verifying a 64-bit key fingerprint) from an existing member before receiving anything.
  Every clipboard item and member list is encrypted with XChaCha20-Poly1305 on top of Tailscale
  WireGuard.
- **Native clipboard history:** Synced items land directly in Windows `Win+V` and KDE Plasma
  Klipper (`Meta+V`), with automatic expiry (TTL). macOS gets an encrypted local history and
  floating clipboard panel (`⇧⌘V`).
- **Privacy by default:** Skips items marked as concealed/transient by password managers, supports
  per-device excluded apps and send/receive modes, stores secrets in the OS keychain, and seals
  `pasta.db` at rest.
- **No cloud servers:** Peers discover and connect directly to each other over your tailnet.

## Install

Every machine needs [Tailscale](https://tailscale.com/download) installed, running, and signed into
the same tailnet. Download the latest build from
[GitHub Releases](https://github.com/paynoattn/pasta-app/releases).

### macOS (Apple Silicon & Intel)

1. Download the universal `.dmg` (`Pasta_<version>_universal.dmg`), open it, and drag **Pasta** to
   **Applications**.
2. Open Pasta from Applications (it lives in the menu bar with no Dock icon) and follow the setup
   flow.
3. To let the `⇧⌘V` panel paste straight into other apps, grant **Accessibility** under **System
   Settings › Privacy & Security › Accessibility**.

See the [macOS setup guide](docs/guides/setup-macos.md) for details, Universal Clipboard bridging,
and troubleshooting.

### Windows (Windows 10 / 11, x64)

1. Download and run the per-user installer (`Pasta_<version>_x64-setup.exe`).
   > Unsigned builds show a Windows SmartScreen prompt — choose **More info › Run anyway** if you
   > verified the download against `SHA256SUMS.txt`.
2. Turn on Windows Clipboard History (**Settings › System › Clipboard**) so synced items appear in
   `Win+V`, and turn off Windows' own **Sync across your devices** to avoid duplicates.
3. If Windows Firewall prompts on first launch, allow Pasta on private networks (Pasta binds to
   Tailscale addresses only).

Uninstalling Pasta removes its `Open at login` entry automatically. See the
[Windows setup guide](docs/guides/setup-windows.md) for details.

### Linux (KDE Plasma 6 on Wayland, x64)

Pasta watches the clipboard over Wayland data-control and integrates with Klipper (`Meta+V`).

- **Arch / CachyOS (AUR):** install `pasta-bin` from [`packaging/aur/pasta-bin`](packaging/aur/pasta-bin/PKGBUILD),
  or build a local checkout with [`packaging/arch/PKGBUILD`](packaging/arch/PKGBUILD).
- **Debian / Ubuntu:** install the `.deb` from GitHub Releases (`sudo apt install ./Pasta_<version>_amd64.deb`).
- **Other distros:** run the `.AppImage` from GitHub Releases (AppImage installs support in-app
  auto-updates; `.deb` and Arch/AUR installs update through your package manager).

If Tailscale reports access denied, grant your user operator access once:

```sh
sudo tailscale set --operator="$USER"
```

See the [KDE Plasma setup guide](docs/guides/setup-kde.md) for details.

## Security

Pasta's threat model, mitigations, and known limits are documented in
[docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md). To report a vulnerability privately, see
[SECURITY.md](SECURITY.md).

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [Security model](docs/SECURITY-MODEL.md)
- [Architecture decision records](docs/adr/README.md)
- [Setup guides](docs/guides/setup-macos.md): [macOS](docs/guides/setup-macos.md) ·
  [Windows](docs/guides/setup-windows.md) · [KDE Plasma](docs/guides/setup-kde.md)
- [Development setup](docs/development.md)
- [Releasing](docs/releasing.md)
- [Contributing](CONTRIBUTING.md)

## License

[MIT](LICENSE). Built with Tauri 2, Rust, and React + TypeScript.
