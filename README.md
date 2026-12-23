# ChudCode

Windows desktop control center for **Claude Code**, **Codex (GPT)**, **Antigravity CLI (Gemini 4 Neon)**, and **Gemini CLI** — with nested subagent sub-sessions in the sidebar, live token/USD budgets, custom themes & wallpapers, and 1-click Git context handoffs.

## What's New in 2.0
- **New workspace layout:** one integrated header, a floating status card, and a wider chat column.
- **Wallpaper themes:** colours can be generated from your wallpaper, and wallpapers can be videos.
- **Lineage panel:** see a chat's subagents, with running counts in the sidebar.
- **Live usage bars:** current Claude readings, including per-model weekly limits, with a red warning when usage is high.
- **Home dashboard:** follows the plan file live, sends typed design answers to the PM chat, and recognises work that has already been merged.
- **ChatGPT Dots:** a floating widget with call controls and image copying.
- **Also new:** project display names, an Ultracode switch for Claude chats, and auto-compact for Gemini and local chats before the next message.

## ChatGPT Dot Avatar
The floating widget shows your Dot's own name with a neutral picture. To use your own, open **Settings → Themes & Backgrounds → Custom Dot avatar** and choose a PNG, JPEG, GIF or WebP image: up to 8 MB, each side 16 to 4096 pixels. **Reset to Default** removes it.
- **Still images** are fitted into the avatar. Animated GIF and WebP images play by themselves.
- **Sprite sheets** must be exactly 1536 × 2288 pixels: 8 columns and 11 rows of 192 × 208 cells. The top row is the idle animation, played left to right at about 5 frames a second. It stops at the first fully transparent cell, so shorter animations work. The other rows aren't used.
- The image is copied into `%APPDATA%\ChudCode` and is only shown on this PC.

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
