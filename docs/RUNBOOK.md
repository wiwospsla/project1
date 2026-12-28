# Runbook

Server: `src/ui/mondstadt_rpg_server.mjs`, default port 18921 (`PORT` overrides). Requires Node with `node:sqlite`. No npm dependencies.

## Start and stop

- Start (hidden window, waits up to 10 s for `/api/health`): `scripts\start_p1.cmd` or `powershell -File scripts\start_p1.ps1 [-OpenBrowser]`.
- The script exits 0 without starting a second server if port 18921 is already listening.
- The script maps the user env var `OPENSKYDIVE_API_KEY` to `P1_LLM_API_KEY`. It uses the configured CodeKey base `https://api.codekey.ai/v1` when present in `OPENSKYDIVE_API_BASE`, otherwise the local proxy `http://127.0.0.1:18911`. Default model is `gemini-helium`, RP timeout 30 s. Explicit P1 settings take priority. Leave the web model and temporary key blank to use the server defaults. Online mode sends relevant story context to the configured provider.
- Foreground start: `npm run start:web`.
- Stop: `Stop-Process -Id <pid>`. The pid is printed by the start script and returned by `/api/health`.

## Health

`GET /api/health` (or `npm run health`) returns HTTP 200 with version, uptimeSec, pid, db integrity (`PRAGMA quick_check`), WAL size, LLM configured flag (never the key), `routes.safeMode`, and backup count. `ok:false` means integrity is not `ok`.

## Backup, checkpoint, restore

- `POST /api/ops/checkpoint` flushes the SQLite WAL.
- `POST /api/ops/backup` writes a labeled copy into `data/backups/` (next to the DB file).
- `GET /api/ops/backups` lists backups.
- Restore (manual): stop the server, copy the chosen backup over `data/rp_store.sqlite`, delete stale `rp_store.sqlite-wal` and `-shm`, start the server, check `/api/health`.
- Keep a copy of the damaged DB before overwriting it.

## Safe mode

Set `P1_SAFE_MODE=1` before starting. Health reports `routes.safeMode: true`. Use it when a normal start misbehaves, then export diagnostics.

```powershell
$env:P1_SAFE_MODE = '1'; scripts\start_p1.cmd
```

## Diagnostics

- `GET /api/ops/diagnostics?limit=50&level=error` returns recent entries (newest first) and counts.
- `GET /api/ops/diagnostics/export` downloads `p1-diagnostics.json` (version, uptime, counts, entries, meta).
- The ring keeps the last 200 entries in memory only; a restart clears it. Strings pass through `redactSecrets`, so API keys and bearer tokens are masked. Raw prompts are never recorded.
- Send an `x-trace-id` request header to correlate a failing request with its entry.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Start script reports no HTTP 200 | Run `npm run start:web` in the foreground and read the error. Confirm Node version and that port 18921 is free. |
| `/api/health` shows `ok:false` | DB integrity failed. Stop, restore the latest backup. |
| LLM replies are `offline_fallback` | `llm.configured` is false, or the gateway failed. Check `P1_LLM_*` variables and `warn` entries with scope `llm-gateway`. |
| HTTP 500 `INTERNAL_ERROR` | Look for scope `http`, code `INTERNAL_ERROR` in diagnostics. |
| Blank or half-rendered UI | The UI shows a notice banner or an isolated error card per panel. Refresh, then restart in safe mode. |
