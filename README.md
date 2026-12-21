# ChudCode

Windows desktop control center for **Claude Code**, **Antigravity CLI (Gemini 4 Neon)**, and **Gemini CLI** — with nested subagent sub-sessions in the sidebar, live token/USD budgets, custom themes & wallpapers, and 1-click Git context handoffs.

## Security & Storage
- Sandboxed Electron renderer (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, strict CSP).
- Each official CLI authenticates directly with its own provider using your existing logins.
- Projects, threads, sub-sessions, and usage ledgers are stored in `%APPDATA%\ChudCode\state.json`.

## Quick Start
1. Run `npm start` in this folder (or run `npm run build:exe` and launch `release/Chud Code/Chud Code.exe`).
2. Click **Add Project Folder** and pick your repository.
3. To use **Gemini 4 Neon** in ChudCode alongside Claude Code, install the official Antigravity CLI in PowerShell:
   ```powershell
   irm https://antigravity.google/cli/install.ps1 | iex
   ```
   Then run `agy` once to sign in with your Google AI membership, and click **Re-scan CLIs** in ChudCode Settings.
4. Click **Budgets → Import Local Claude Usage History** to pull in your existing `~/.claude/projects/` token and cost history.

## License
GNU General Public License v3.0 or later — see [LICENSE](LICENSE).
