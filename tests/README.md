# Tests

```
npm test               # unit tests (offline, a few seconds)
npm run test:live      # live tests (real claude CLI on Haiku, several minutes, uses tokens)
npm run test:all       # both
npm test -- store      # only files whose name contains "store" (works for all three)
```

`tests/run.mjs` bundles each `*.test.ts` with the repo's esbuild into `tests/.out/` (ignored by
git), runs every file in its own node process with a time limit, prints a PASS/FAIL table and exits
non-zero if anything failed. Tests use `node:test` and `node:assert`; there are no extra dependencies.
Raise a file's time limit with a `// @timeout <seconds>` comment (default: 60 s unit, 600 s live).

`npm run typecheck` does not cover `tests/`.

## Unit tests (`tests/unit/`)

Fast, no CLI, no network. The runner gives each file a throwaway `USERPROFILE` / `APPDATA` /
`LOCALAPPDATA`, preloads `helpers/offline-guard.cjs` (blocks `fetch`, non-loopback sockets and
launching `claude`, `agy`, terminals and similar) and replaces `electron` with `stubs/electron.ts`.
`git` must be on PATH. Some checks are Windows-only and skip elsewhere.

| File | Covers |
|---|---|
| `mainSecurity` | external URLs, openable file types, sensitive-file blocking, IPC sender checks |
| `sessionCoalescer` | batching of `session-updated` before IPC |
| `cliRunner` | launch without `cmd.exe`, argv value checks, permission modes, `get_usage` request |
| `gitHardening` | hostile repo git config is not executed |
| `remoteServer` | allowlists, attachment / image paths, Host guard, CORS, static files |
| `sessionMgmt` | session tools: ids, names, refusals, limits, approval cards, export |
| `store` | throttled atomic saves, retries, load clean-up |
| `claudeUsage` | usage payload parsing, live source first, fallbacks |
| `claudePlan` | plan read from `claude auth status`, limit-reset hand-over and confirmation, no made-up plan or quota |
| `providerAvailability` | which providers' models and usage are shown: Claude only, several, none, offline, loading, old chats |
| `providerConnections` | sign-in checks (`claude auth status`, `agy login --status`, Codex), last-known state, live changes |
| `usageAnalytics` | official Gemini usage stays off, manual readings, opening agy |
| `geminiCalibration` | calibration maths, labels, validation |
| `crashLogger` | crash log writing and rotation |
| `autoResume` | limit reset parsing, scheduling, restart, cancel, give-up; real runner with a fake CLI script |
| `heavyCommand` | Gaming Mode: which typed commands are a build or an in-game test, and the `chud-heavy` command instead |
| `heavyJobs` | the queue, the loopback server and real `chud-heavy` processes with dummy programs |
| `heavyGate` | which started processes count, and holding them at their start, against a made-up process table |

## Live tests (`tests/live/`)

**These cost tokens** (a few dozen short Haiku turns per full run) and need `claude` installed and
signed in. They use a temp data folder and temp project folders, never `%APPDATA%\ChudCode`. The CLI
itself still saves its transcripts for those temp folders under `~/.claude`. A guard in
`helpers/live.ts` refuses to start any app turn that is not on a Haiku model.

| File | Covers |
|---|---|
| `persistent` | one process per chat, background tasks, Stop, model switch, hard stop |
| `sessions` | `ccd_session` / `ccd_session_mgmt` end to end, including worktrees and approvals |
| `interruptBackground` | `interrupt` with `spare_background_tasks` keeps background shell and agent |
| `usage` | `get_usage` reply routed to `requestLiveClaudeUsage` (shape only) |
| `aiTitle` | a new chat is named by Claude (`generate_session_title`); a renamed chat keeps its name |
| `heavyGate` | Gaming Mode's gate with its native part and mock games: overlap on and off, nesting, crashes. Windows, no tokens |
| `heavyGateProviders` | the same for a script run by Claude, GPT (sandboxed and not) and, with `TEST_GEMINI=1`, Gemini |

Live tests depend on a model following instructions, so a single odd failure is worth one re-run
before you dig in.

## Known issues

A test marked `todo: 'KNOWN ISSUE: …'` documents a real gap that is not fixed. It fails without
failing the run and is listed under the table. When you fix one, remove its `todo`.

## Rules for new tests

- Never run headless `agy -p`, read `~/.gemini` credential files or call Google APIs. Use made-up
  paths and dummy files for anything credential-shaped.
- Never touch the real app data folder, and don't import `electron/main.ts` (it starts the app's
  services on import).
