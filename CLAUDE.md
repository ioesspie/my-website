# Agent Instructions — Ioesspie Portfolio

This repository uses a three-layer documentation system to minimize redundant exploration:

1. **Layer 1 — Permanent Architecture:** [`PROJECT.md`](PROJECT.md) (authoritative architecture, schema, API, security, deployment, and conventions).
2. **Layer 1B — Infrastructure & Operations:** [`docs/infrastructure/ORACLE_SERVER.md`](docs/infrastructure/ORACLE_SERVER.md) (Oracle Cloud VM, systemd, Nginx, Polkit, networking) and [`docs/BACKUP_GUIDE.md`](docs/BACKUP_GUIDE.md) (backup & recovery manual). See [`docs/README.md`](docs/README.md) for the full documentation index.
3. **Layer 2 — Implementation Plans:** `docs/plans/` (one Markdown file per upcoming substantial feature).
4. **Layer 3 — Progress & History:** `docs/progress/` (one Markdown file per completed substantial task, recording actual outcomes and verification).

## Working Rules

- **Read [`PROJECT.md`](PROJECT.md) first** before proposing or making architectural changes.
- **Read [`docs/infrastructure/ORACLE_SERVER.md`](docs/infrastructure/ORACLE_SERVER.md) before** making infrastructure or deployment changes, and **read [`docs/BACKUP_GUIDE.md`](docs/BACKUP_GUIDE.md) before** changing backup functionality.
- **Never assume planned production configuration is already deployed:** Always verify actual infrastructure state before executing server modifications.
- **Targeted inspection only:** After reading `PROJECT.md` (and any relevant plan/progress file), inspect only the specific source files needed for your task.
- **Do not duplicate functionality:** Check existing helpers, middleware, validation (`server/validate.js`), and CLI tooling before adding new ones.
- **Preserve architecture and conventions:** Follow the existing CommonJS, Express router, SQLite migration, and security patterns unless a change is explicitly justified.
- **Distinguish implemented vs. planned:** Never treat a plan in `docs/plans/` or a template in `deploy/` as proof that a feature is implemented or deployed.
- **Evidence-based verification:** Never claim a test, check, or command passed unless you ran it after your final edit and observed it pass.
- **Git & deployment safety:** Do **not** stage, commit, push, or deploy anything unless explicitly instructed by the user. Never include secrets, API keys, or passwords in documentation or code.

## Documentation Maintenance Rules

1. `PROJECT.md` describes the current architecture.
2. Files in `docs/plans/` describe intended future implementations.
3. Files in `docs/progress/` describe completed work and its actual verification.
4. When an implementation changes architecture, update `PROJECT.md`.
5. When starting a substantial task, create or update its plan in `docs/plans/`.
6. When completing a substantial task, create or update its progress record in `docs/progress/`.
7. Do not duplicate large sections of documentation across files; use relative Markdown links (e.g., to [`docs/BACKUP_GUIDE.md`](docs/BACKUP_GUIDE.md)).
8. Remove outdated information when it becomes incorrect.
9. Never treat a plan as proof that a feature has been implemented.
10. Never claim a test passed without evidence.
