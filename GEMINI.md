# Gemini / Antigravity Project Instructions — Ioesspie

This repository uses a three-layer documentation system (see [`CLAUDE.md`](CLAUDE.md)):

1. **Layer 1 — Permanent Architecture:** [`PROJECT.md`](PROJECT.md) (authoritative architecture, schema, API, security, deployment, and conventions).
2. **Layer 1B — Infrastructure & Operations:** [`docs/infrastructure/ORACLE_SERVER.md`](docs/infrastructure/ORACLE_SERVER.md) (Oracle Cloud VM, systemd, Nginx, Polkit, deploy workflow) and [`docs/BACKUP_GUIDE.md`](docs/BACKUP_GUIDE.md) (backup & disaster recovery manual). See [`docs/README.md`](docs/README.md) for the central documentation index.
3. **Layer 2 — Implementation Plans:** `docs/plans/` (e.g. [`docs/plans/task-2-offsite-backups.md`](docs/plans/task-2-offsite-backups.md)).
4. **Layer 3 — Progress & History:** `docs/progress/` ([`task-1-server-backups.md`](docs/progress/task-1-server-backups.md), [`task-2-offsite-backups.md`](docs/progress/task-2-offsite-backups.md), [`task-3-deploy-script.md`](docs/progress/task-3-deploy-script.md)).

## Required Workflow

- **Skip repo/doc reading for casual or general questions:** If the user is asking a general/conceptual question or explicitly asks not to read files, answer directly without reading `PROJECT.md` or source files.
- **Read [`PROJECT.md`](PROJECT.md) first** when answering repo-specific technical questions, planning features, or proposing/making code or architectural changes.
- **Inspect only relevant files** after reading `PROJECT.md` and any applicable plan/progress file—do not scan the entire repository unnecessarily.
- **Follow all rules in [`CLAUDE.md`](CLAUDE.md)** (preserve conventions, avoid duplicating existing helpers, distinguish implemented vs. planned work, never claim a test passed without running it, update `PROJECT.md`/`docs/plans/`/`docs/progress/` as work progresses, and never commit/push/deploy unless explicitly instructed).
