# Chud Code — Project Rules

## HARD RULE: Always build the standalone app
- After **any** code change in this repo, always run `npm run build:exe` (NOT just `npm run build`).
- The user runs `release/Chud Code/Chud Code.exe`; `npm run build` only writes `dist/` and `dist-electron/` and does **not** update `release/Chud Code/resources/app/`.
- Never leave changes unbuilt, never tell the user to run the build themselves, and never wait to be asked to build.
