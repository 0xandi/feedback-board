---
status: accepted
date: 2026-11-30
---

# Sync runs lazily after reads and from cron, under one lock

A sync starts after a board read when the last one is older than 60 seconds, run after the response through a host-supplied `waitUntil` (Next `after`, Vercel or Cloudflare `waitUntil`, nothing on plain Node). Hosts that want a fixed cadence call a secret-protected sync route from cron. A Postgres advisory lock and a `last_synced_at` row make sure one sync runs at a time across all instances and triggers, which protects the tracker's rate limit.

## Considered options

- **`setInterval` in the host (v0.1):** never fires on serverless hosts; every instance syncs at once on multi-instance hosts.
- **Cron only:** a forgotten cron means the board silently never syncs.
- **Lazy only:** a board nobody opens never syncs.
