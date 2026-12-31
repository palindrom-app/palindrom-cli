# Security Policy

## Supported Versions

Only the latest published release of `@palindrom-app/cli` receives security fixes.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately through either:
- **GitHub Security Advisories** (Private Vulnerability Reporting on this repository), or
- Email: `security@palindrom.ca`

Include a clear description of the issue, steps to reproduce (or a minimal proof-of-concept file/command), and the affected version. We aim to acknowledge reports within 48 hours and coordinate a fix before public disclosure.

## Security Design Overview

- **Zero runtime dependencies**: `@palindrom-app/cli` ships as a single self-contained bundle with no third-party runtime dependencies.
- **Offline by default**: parsing, validation, and CSV export happen strictly in memory on the local workstation. No media files or ticket-buyer PII leave the computer.
- **Scoped credentials & local trust**: API keys are role-scoped (`palindrom_producer_`, `palindrom_venue_`, `palindrom_society_`), stored with `0600` permissions, transmitted only over HTTPS (`redirect: "error"`), and collective society distributions require local per-member confirmation (`approved-members.json`).
- **MCP safeguards**: MCP tools are isolated by profile (`producer` vs `venue`; `society` is never exposed), restrict readable/writable file types and output directories (`PALINDROM_OUTPUT_DIR`), and require human approval via MCP elicitation before any network submission.
