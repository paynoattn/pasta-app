# 0016. Use the first Tailscale CLI that runs

- Status: Accepted
- Date: 2026-11-29
- Supersedes: the CLI discovery order in ADR 0002 (Decision)

## Context

ADR 0002 picked the first Tailscale CLI that exists. On a Mac with Homebrew's `tailscale`
and no `Tailscale.app`, `/usr/local/bin/tailscale` was still there: a script that runs the
CLI inside the app bundle. It existed, so Pasta chose it over the working
`/opt/homebrew/bin/tailscale`. Every call failed with `No such file or directory`, and
Pasta never listened for peers or dialed them.

## Decision

- `PASTA_TAILSCALE_CLI` is still used as given. Otherwise, the order is `PATH`, then the
  known install paths, and the first one where `tailscale version` exits 0 within 3 s
  wins. That command doesn't need the daemon.
- macOS known paths: `/Applications/Tailscale.app/Contents/MacOS/Tailscale`,
  `/opt/homebrew/bin/tailscale`, `/usr/local/bin/tailscale`. Windows and Linux paths are
  as in ADR 0002.
- If none runs, the error names the first one found and why it didn't run.
- The result is cached. A CLI that later can't be started, or whose script exits 126 or
  127, is dropped from the cache, and the next call looks again.

## Consequences

- Finding the CLI starts a process per candidate, so `Tailscale::locate()` is async.
- While no CLI runs, each discovery poll tries the existing candidates again.
- A CLI that starts but reports another error (e.g. the daemon is down) stays in use.
