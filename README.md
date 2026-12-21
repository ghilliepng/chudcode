# ChudCode

Windows desktop control center for **Claude Code**, **Antigravity CLI (Gemini 4 Neon)**, and **Gemini CLI** — with nested subagent sub-sessions in the sidebar, live token/USD budgets, custom themes & wallpapers, and 1-click Git context handoffs.

## Security & Storage
- Sandboxed Electron renderer (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, strict CSP).
- Each official CLI authenticates directly with its own provider using your existing logins.
- Projects, threads, sub-sessions, and usage ledgers are stored in `%APPDATA%\ChudCode\state.json`.

## Quick Start
1. Launch **Chud Code.exe** (or run `npm start` if building from source).
2. Chud Code automatically detects installed CLIs (**Claude Code**, **Antigravity / Gemini**, **Codex**, and **Local Qwen**) and reads your existing local usage history on launch — no manual import needed.
3. If a CLI isn't installed or signed in yet, click **Install & Connect** or **Sign in** right inside Chud Code (**Settings → CLIs** or the prompt shown in chat). Chud Code auto-detects it as soon as you switch back.
4. Click **Add Project Folder** (or **Import existing sessions (Claude, GPT, Gemini)** on the home screen) to start working.

## Auto-Updates
Packaged Windows builds downloaded from GitHub Releases automatically check the rolling release channel on launch and stage verified updates in the background (with a **Restart** prompt when ready). Updates are skipped automatically when running from a source checkout. To opt out, launch with `--no-auto-update`, set `CHUD_DISABLE_AUTO_UPDATE=1`, or place an empty `.no-auto-update` file next to `Chud Code.exe`.

## Mobile Companion (Optional)
You can connect a phone over LAN / direct tunnel, or self-host your own permanent discovery Worker using [chud-connect/README.md](chud-connect/README.md).

## License
GNU General Public License v3.0 or later — see [LICENSE](LICENSE). The Home dashboard is adapted from MIT-licensed code; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
