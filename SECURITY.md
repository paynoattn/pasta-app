# Security Policy

## Reporting a Vulnerability

Please report security vulnerabilities privately using
[GitHub Private Vulnerability Reporting](https://github.com/paynoattn/pasta-app/security/advisories/new)
(the **Security › Advisories › Report a vulnerability** flow on this repository).

Do **not** open a public GitHub issue or pull request for an undisclosed vulnerability.

### What to include

- Affected Pasta version(s) and operating system(s)
- A clear description of the issue and its impact
- Reproduction steps or a minimal proof of concept
- Any suggested mitigation or fix, if you have one

### What to expect

- Maintainers will acknowledge your report and triage its severity as soon as possible.
- Please allow reasonable time to investigate, prepare a fix, and ship a release before public
  disclosure.

## Supported Versions

Only the latest release on `main` receives security fixes.

## Threat Model & Known Limits

Before reporting, please review [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md) to see what Pasta
protects against and which limits are intentional or inherent to OS clipboards (for example, any
local app can read the OS clipboard once an item is placed there).
