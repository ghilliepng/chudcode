# Chud Code Roadmap (Deferred / Future Ideas)

Items discussed and intentionally deferred for later implementation (do not build without explicit user approval).

---

## Tier 1 — Remaining
- **Inline Diff Review Comments + 1-Click File Revert + Game-File Guardrails**
  - Click any line in the Git diff viewer to drop inline comments and hit **"Send Review to Agent"** to package them into a single `file:line` prompt.
  - 1-click **Revert File** next to each changed file in the Git panel.
  - Visual guardrail badges when an agent modifies sensitive serialized game files (`.unity`, `.prefab`, `.asset`, `.mat`, `.meta`, `.blend`).

## Tier 2 — Game-Dev Speedups
- **Project Script Runner + Collapsible Terminal Drawer**
  - Auto-detect `Tools/*.ps1` (e.g. `Build`, `Test`, `Smoke`, `Record`, `Showcase`) and `package.json` scripts into 1-click Run buttons with a live bottom output drawer.
  - 1-click **"Send Failure to Agent"** button to pipe failing build/test output directly into the active chat.

## Tier 3 — Nice-to-Have
- **"Pitch Variants" / Multi-Model Design Bake-Off**
  - Send one design prompt (boss phase, UI layout, shader look) to 2–3 models in parallel in read-only plan mode to compare approaches side-by-side before coding.
- **Scheduled / Overnight Automations**
  - Recurring or overnight background jobs (smoke tests, licence audits, broken `.meta` sweeps) delivered to an Automations Inbox.

## Earlier Ideas Kept on Hold
- **Per-Turn Git Checkpoints ("Time Machine" Rollback)** via `git stash create`.
- **Background Completion Alerts** (Windows toast notifications + audio cues when unfocused).
- **Concurrent Same-Folder Edit Warning** (lightweight non-blocking warning if two sessions edit the exact same project folder simultaneously — preferred over silent auto-worktrees due to Unity `Library/` and `node_modules/`).
