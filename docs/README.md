# Ioesspie Documentation Hub

Central index of all project documentation for both humans and AI coding agents.

## Documentation Layers

| Layer | Purpose | File(s) |
|---|---|---|
| **Agent Rules** | How AI coding agents must work in this repo | [`../CLAUDE.md`](../CLAUDE.md) · [`../GEMINI.md`](../GEMINI.md) |
| **Layer 1: Architecture** | Authoritative system architecture, schema, APIs, security | [`../PROJECT.md`](../PROJECT.md) |
| **Layer 1B: Infrastructure** | Oracle Cloud VM, systemd, Nginx, Polkit, DNS & hosting | [`infrastructure/ORACLE_SERVER.md`](infrastructure/ORACLE_SERVER.md) |
| **Operational Manual** | Task 1 & Task 2 backup, OCI/MacBook sync, local macOS dev & disaster recovery runbooks | [`BACKUP_GUIDE.md`](BACKUP_GUIDE.md) |
| **Layer 2: Plans** | Implementation plans (historical & upcoming) | [`plans/task-2-offsite-backups.md`](plans/task-2-offsite-backups.md) |
| **Layer 3: Progress** | Completed tasks & actual verification records | [`progress/task-1-server-backups.md`](progress/task-1-server-backups.md) · [`progress/task-2-offsite-backups.md`](progress/task-2-offsite-backups.md) · [`progress/task-3-deploy-script.md`](progress/task-3-deploy-script.md) |

## Quick Navigation ("Where do I look?")

- **Understand the app, DB tables, or API routes:** [`../PROJECT.md`](../PROJECT.md)
- **Deploy to production (`npm run deploy:oracle`):** [`infrastructure/ORACLE_SERVER.md#9-deployment--maintenance-commands`](infrastructure/ORACLE_SERVER.md#9-deployment--maintenance-commands)
- **Deploy, configure systemd/Nginx/Polkit, or troubleshoot Oracle:** [`infrastructure/ORACLE_SERVER.md`](infrastructure/ORACLE_SERVER.md)
- **Run local backups on macOS or restore a database/uploads:** [`BACKUP_GUIDE.md`](BACKUP_GUIDE.md)
- **Implement off-site OCI + MacBook backups (Task 2):** [`plans/task-2-offsite-backups.md`](plans/task-2-offsite-backups.md)
- **See what was built, tested & deployed (Progress History):** [`progress/task-1-server-backups.md`](progress/task-1-server-backups.md) · [`progress/task-2-offsite-backups.md`](progress/task-2-offsite-backups.md) · [`progress/task-3-deploy-script.md`](progress/task-3-deploy-script.md)
- **First-time local setup & npm scripts:** [`../README.md`](../README.md)
