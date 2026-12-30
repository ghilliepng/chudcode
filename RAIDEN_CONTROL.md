# ChatGPT Dot local control (opt-in)

> `raiden` in file, script and environment-variable names (`raiden-ctl.mjs`, `raiden-control.json`, `CHUD_RAIDEN_DATA_DIR`) and in the `external:raiden` sender id is this feature's original name, kept so existing clients and consent keep working. It works with any Dot, whatever its name.

This bridge is for the owner's Dot / authorized same-Windows-user client. It runs only on IPv4 loopback, has a random per-start bearer capability, rejects browser Origins, and is separate from Chud Connect pairing and internal agent MCP identities. The descriptor lives in the app's user-owned data directory and is never printed or passed as an argument. Same-user OS processes can read that descriptor: enable only on a trusted PC. It is not a public remote API.

## Activation
After installing the build, in Chudcode Settings > Remote Control, explicitly enable **ChatGPT Dot local control**. This does not enable Chud Connect or expose a port on the LAN. Turning off revokes the token, disables dashboard roadmap task starting, and removes any pending queue entries from your Dot (messages already started are not interrupted). The connected desktop must remain online. Do not start the build alongside the live application with the same data directory.

### Dashboard roadmap task start (separate opt-in, off by default)
Starting existing dashboard roadmap tasks from your Dot is gated by a **second, separate switch** under **ChatGPT Dot local control**: **Allow starting dashboard roadmap tasks** (disabled by default, even if local control is already enabled).
- Enable it only after restarting into the updated build, in **Settings > Remote Control > ChatGPT Dot local control > Allow starting dashboard roadmap tasks**.
- Turning off either switch immediately disables `roadmap-start`.
- This capability is strictly for the authenticated Dot bridge; it does **not** weaken or bypass PM agent gates (`external:raiden` messages to PM chats remain unable to authorize protected dashboard sessions).

## Commands (from the installed app's resources/app/scripts directory or repository scripts)
- `node raiden-ctl.mjs projects`
- `node raiden-ctl.mjs threads`
- `node raiden-ctl.mjs thread <exact-thread-id>`
- `node raiden-ctl.mjs models` (includes `roadmapModels` with exact route keys, canonical models, and allowed efforts)
- `node raiden-ctl.mjs roadmap-tasks <exact-project-id>`
- `node raiden-ctl.mjs roadmap-task <exact-project-id> <exact-task-id>`
- `'{"requestId":"<unique-id>","projectId":"__no_folder__","title":"Dot integration test","provider":"claude","model":"<model from models>","effort":"low"}' | node raiden-ctl.mjs create`
- `'{"requestId":"<unique-id>","threadId":"<exact-thread-id>","message":"Reply only OK. Do not modify files.","queueIfBusy":false}' | node raiden-ctl.mjs send`
- `'{"requestId":"<unique-id>","projectId":"<exact-project-id>","taskId":"<exact-task-id>","model":"claude-sonnet","effort":"high"}' | node raiden-ctl.mjs roadmap-start`

### Roadmap task-start behavior & safety boundaries
- **Exact validation:** `roadmap-start` requires an exact existing `projectId`, exact existing `taskId` in that project's `ROADMAP.json`, an exact supported roadmap `model` route key (e.g. `claude-sonnet`, `claude-opus`, `claude-fable`, `astra`, `gemini`, `gemini-helium`, or its exact canonical model ID), and an exact `effort` supported by that model. Unknown or override fields (`force`, `confirmed`, `permissionMode`, `codexFullAccess`, etc.) are rejected with HTTP 400.
- **Normal dashboard start path (no force starts):** Uses the normal dashboard scheduler path (`forced = false`) and honors unfinished dependencies, active file/lock conflicts, PC resource limits, schedule windows, provider quota/pace limits, paused queues, PM plan-sync holds, acceptance criteria, host policy (`CHUD_ROADMAP_CONFIG`), and provider connection status. If a task cannot start right now, no lingering approval ticket is left behind.
- **Clear statuses:** Returns `status: "started"` (`ok: true`, with `sessionId`, `phase: "running"`), `status: "blocked"` (disabled opt-in, already running/completed, dependency/conflict hold, resource/window/quota/pace/pause limit, disconnected provider, missing acceptance criteria, plan hold), or `status: "confirmation_required"` (unanswered design decisions, chat waiting for owner confirmation, deferred/rejected task, restarting a task with an existing chat or PR, or an already-queued owner approval with a different model/effort).
- **Idempotent & auditable:** Resubmitting the exact same `requestId` and JSON payload within one bridge lifetime returns the original receipt without starting a second chat; reusing a `requestId` with a different payload returns HTTP 409. Every request is recorded with `actor: "external:raiden"` (never impersonating the user) in `<AppData>\ChudCode\raiden-roadmap-audit.jsonl`, the main process `raiden` event log, and the task's `ROADMAP.json` history note. If a response is uncertain, inspect `roadmap-task <projectId> <taskId>` before retrying.

When ChatGPT Dot local control is explicitly enabled with the permission disclosure, new threads use Auto for Claude/Gemini and Full Access for GPT. Existing installations with only the earlier Ask-mode grant must enable the single switch again. This only affects new threads and cannot be selected by the local client; sends are separate and respect existing settings. Busy threads are refused by default; queueing must be explicitly requested. Queued messages are in-memory (not persisted across app restarts), and remain subject to existing peer-turn limits. A queued result means accepted, not delivered; verify actual thread activity later. Requests are idempotent within one bridge lifetime when resubmitted with exactly the same requestId and JSON. If the bridge restarts or a response is uncertain, inspect the actual thread first rather than re-sending automatically.

Your Dot is visible as an external peer, under its own name when Chudcode knows it and as "ChatGPT Dot" otherwise. It cannot impersonate the human, change permission modes, approve confirmations, run arbitrary commands, stop, archive or delete threads. Use explicit user direction for each message and thread creation, especially when model usage or active project work is involved.

Image messages: use the same send command with an optional `imagePaths` array of absolute local files (or inline `images` with `name` and `base64Data`). Up to four PNG/JPEG/GIF/WebP images, 12 MiB total. Only idle targets; image messages cannot queue. The server receives validated bytes, not arbitrary local paths, and stores them as normal chat attachments.
