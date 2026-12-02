# Contributing to Pasta

Thanks for helping improve Pasta. Please read the [architecture overview](docs/ARCHITECTURE.md) and
[security model](docs/SECURITY-MODEL.md) before making larger changes.

## Prerequisites & local setup

See [docs/development.md](docs/development.md) for platform prerequisites (Rust, Node 24, pnpm,
Tauri system libraries, and Tailscale).

```sh
pnpm install
pnpm tauri dev
```

## Checks before opening a PR

Run the full check suite and make sure it passes cleanly:

```sh
pnpm check
```

`pnpm check` verifies version consistency across manifests, TypeScript typechecking, ESLint,
Prettier, Vitest, `cargo fmt --all --check`, `cargo clippy --workspace --all-targets -- -D warnings`,
and `cargo test --workspace`.

### Regenerating TypeScript IPC bindings

Types in `src/ipc/bindings/` are generated from Rust (`src-tauri/src/views.rs`) via `ts-rs` when
`cargo test -p pasta-app` runs. If you change an IPC type, commit the updated bindings alongside
your Rust changes; CI verifies they are up to date.

## Conventions

- **Rust does the work; React is UI.** Clipboard, networking, crypto, and storage logic live in
  `crates/`. The frontend talks to Rust through typed commands in `src/ipc/`.
- **Never log or print clipboard contents** — not even in tests, examples, or diagnostics. Log item
  IDs, byte lengths, and keyed hashes only.
- **Document every `unsafe` block** with a `// SAFETY:` comment (`clippy::undocumented_unsafe_blocks`
  is enforced by CI). Keep `unsafe` confined to `pasta-crypto`, OS clipboard adapters, and the
  macOS NSPanel integration.
- **Formatting:** LF line endings (`.gitattributes`), Prettier (`pnpm format`), and `rustfmt`
  (`cargo fmt --all`).
- **ADRs:** Record architectural decisions and spikes in `docs/adr/` using
  [`docs/adr/template.md`](docs/adr/template.md). Never rewrite an accepted ADR; supersede it.
- **Commits:** One logical change per commit with a conventional prefix (`feat`, `fix`, `docs`,
  `ci`, `chore`, `spike`) and issue reference when applicable, e.g. `fix: handle locked keychain (#42)`.

## Security issues

Do not open public issues for security vulnerabilities. Follow the private reporting process in
[SECURITY.md](SECURITY.md).
