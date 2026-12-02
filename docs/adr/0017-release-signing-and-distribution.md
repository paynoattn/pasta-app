# 0017: Release signing, installers, and distribution

- **Date:** 2026-12-01
- **Status:** Accepted
- **Issues:** #56, #57, #58, #59

## Context

Pasta needs repeatable builds and installers for macOS, Windows, and Linux, a signed auto-updater
manifest (`latest.json`), and a license before cutting public v1 releases. At the same time,
maintainers should be able to build unsigned locally and in CI without holding production signing
credentials, and optional code-signing credentials should drop into GitHub Actions cleanly when
provisioned.

## Decisions

### 1. License: MIT

The repository, Cargo workspace, npm package, and Arch/AUR `PKGBUILD`s use the **MIT** license.
MIT is permissive, familiar to contributors, and avoids friction when redistributing packages.

### 2. macOS signing & notarization (#56)

- Build a **universal binary** (`universal-apple-darwin`: `aarch64-apple-darwin` +
  `x86_64-apple-darwin`) packaged as `.app` and `.dmg`, targeting macOS 13.0+.
- Enable **Hardened Runtime** (`bundle.macOS.hardenedRuntime: true`) with
  `src-tauri/entitlements.plist` containing `<dict/>` (intentionally **no App Sandbox**, no JIT,
  and no disabled library validation). Pasta must stay unsandboxed to run the Tailscale CLI
  (ADR 0002), access the login keychain, and post `⌘V` via Accessibility.
- Authenticate notarization in CI with an **App Store Connect API key** (`APPLE_API_KEY`,
  `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`) plus a **Developer ID Application** `.p12` certificate
  (`APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`). Using the API key avoids Apple ID 2FA and
  app-specific password rotation issues.
- Keep a **stable Developer ID signing identity** across releases so macOS preserves the user's
  Accessibility grant and login-keychain "Always Allow" ACL across updates.
- Verify `codesign --verify --deep --strict`, hardened runtime flags, and `.dmg` notarization +
  stapling (`xcrun notarytool` + `xcrun stapler`) in the release workflow.
- Signing is optional when all Apple secrets are absent (allowing dry-run unsigned releases), but
  **fails fast** if only a subset of Apple secrets is set.

### 3. Windows signing & NSIS installer (#57)

- Ship a **per-user NSIS installer** (`bundle.windows.nsis.installMode: "currentUser"`), which
  installs without UAC elevation.
- Clean up Pasta's per-user autostart entry on uninstall via `src-tauri/windows/hooks.nsh`
  (`NSIS_HOOK_POSTUNINSTALL`, guarded by `$UpdateMode <> 1`, deleting
  `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\Pasta` only after a real uninstall so
  cancelled uninstalls and in-place upgrades preserve Open at login).
- Because per-user NSIS does not elevate, it cannot add a Windows Defender Firewall rule during
  install; users approve the standard Windows Firewall prompt on first run (or add the scoped rule
  documented in `docs/development.md`).
- **Signing route:** start **unsigned** for personal/early public releases, with an **optional
  Azure Trusted Signing hook** wired into `.github/workflows/release.yml` via a temporary Tauri
  `--config` overlay (`bundle.windows.signCommand` invoking Microsoft's pinned `sign` CLI
  `0.9.1-beta.26552.4`).
  - _Why Azure Trusted Signing over an OV/EV cert:_ traditional OV/EV certificates now require
    hardware tokens or cloud HSMs and cost hundreds of dollars per year, while Azure Trusted
    Signing is usage-priced and builds SmartScreen trust quickly once provisioned.
  - Keeping `signCommand` in a CI-only overlay (rather than `tauri.conf.json`) keeps local and PR
    CI builds working without Azure credentials.

### 4. Release pipeline & updater manifest (#58)

- Trigger `.github/workflows/release.yml` on `v*` tags (and `workflow_dispatch` for dry-run builds).
- Validate version consistency across all five version files (`Cargo.toml`, `package.json`,
  `src-tauri/tauri.conf.json`, `packaging/arch/PKGBUILD`, `packaging/aur/pasta-bin/PKGBUILD`) and
  the `v*` tag using `scripts/check-versions.mjs` (also enforced in `ci.yml`).
- Build each OS with `pnpm tauri build` in a matrix job, upload artifacts to workflow storage, and
  publish in a single final `publish` job that:
  1. Generates conventional-commit release notes (`scripts/release-notes.mjs`).
  2. Generates `latest.json` (`scripts/generate-latest-json.mjs`) when updater `.sig` files exist,
     cryptographically verifying each detached minisign signature against its artifact and
     `PASTA_UPDATER_PUBKEY`, checking the tab-delimited `version:` trusted-comment field (matching
     `requireSignedVersion: true` in `src-tauri/src/startup.rs`), and using the release commit's
     UTC timestamp as a deterministic `pub_date`.
  3. Writes `SHA256SUMS.txt`.
  4. Creates (or updates if still draft, pruning stale assets) a **draft** GitHub Release on
     `push` tag events only; refuses to overwrite an already-published release.
  - _Why a dedicated `publish` job instead of parallel `tauri-action` uploads:_ eliminates races
    updating `latest.json` across three concurrent runners, guarantees macOS `.dmg` notarization
    and stapling finish before upload, and allows `workflow_dispatch` dry runs without creating a
    GitHub Release.
- Enable `createUpdaterArtifacts: true` and `plugins.updater.pubkey` via the CI release overlay
  only when both `TAURI_SIGNING_PRIVATE_KEY` and `PASTA_UPDATER_PUBKEY` are configured (failing
  fast if only one is set). Add `cargo:rerun-if-env-changed` directives for `PASTA_UPDATER_PUBKEY`
  and `PASTA_UPDATER_ENDPOINT` in `src-tauri/build.rs` so cached builds never silently omit updater
  config.
- In `latest.json`, register Linux under **`linux-x86_64-appimage` only** (not bare `linux-x86_64`)
  so `.deb`, Arch, and AUR installations do not attempt to self-update with an AppImage.
- The repository is already public, so GitHub Releases serves `latest.json` without authentication.

## Consequences

- Local builds and PR CI stay unsigned and require zero secrets.
- Adding Apple, Azure, or Tauri updater secrets in GitHub automatically activates signing,
  notarization, and `latest.json` generation on the next `v*` tag without editing workflow files.
- Losing `TAURI_SIGNING_PRIVATE_KEY` breaks in-app updates for deployed builds; key backup is
  documented in [`docs/releasing.md`](../releasing.md).
- Windows users see a SmartScreen warning until Azure Trusted Signing credentials are configured.
