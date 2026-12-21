// Regenerates shared/codexProtocol/ from the installed Codex CLI:
//
//   node shared/codexProtocol/regenerate.mjs
//
// Runs `codex app-server generate-ts` into a temp folder, then copies only the ROOTS below and every
// type they import (the generated files are untouched). Add a root here when Chud Code starts using
// another protocol type, rather than writing the shape by hand.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOTS = [
  'InitializeParams',
  'InitializeResponse',
  'v2/Thread',
  'v2/ThreadStartParams',
  'v2/ThreadResumeParams',
  'v2/TurnStartParams',
  'v2/TurnStartResponse',
  'v2/TurnInterruptParams',
  'v2/ItemStartedNotification',
  'v2/ItemCompletedNotification',
  'v2/AgentMessageDeltaNotification',
  'v2/ReasoningSummaryTextDeltaNotification',
  'v2/ReasoningTextDeltaNotification',
  'v2/CommandExecutionOutputDeltaNotification',
  'v2/TurnStartedNotification',
  'v2/TurnCompletedNotification',
  'v2/ErrorNotification',
  'v2/ThreadTokenUsageUpdatedNotification',
  'v2/CommandExecutionRequestApprovalParams',
  'v2/CommandExecutionRequestApprovalResponse',
  'v2/FileChangeRequestApprovalParams',
  'v2/FileChangeRequestApprovalResponse',
  'v2/PermissionsRequestApprovalParams',
  'v2/PermissionsRequestApprovalResponse',
  'v2/ToolRequestUserInputParams',
  'v2/ToolRequestUserInputResponse',
  'v2/McpServerElicitationRequestParams',
  'v2/McpServerElicitationRequestResponse',
  'v2/ModelListParams',
  'v2/ModelListResponse',
  'v2/GetAccountParams',
  'v2/GetAccountResponse',
  'v2/GetAccountRateLimitsResponse',
  'v2/AccountRateLimitsUpdatedNotification',
  'v2/AskForApproval',
  'v2/SandboxMode',
  'v2/SandboxPolicy',
  'v2/ApprovalsReviewer',
  'v2/UserInput',
  'v2/ThreadStartResponse',
  'v2/ThreadResumeResponse',
  'v2/ServerRequestResolvedNotification',
];

const dest = path.join(path.dirname(fileURLToPath(import.meta.url)), 'generated');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-ts-'));
const version = spawnSync('codex', ['--version'], { encoding: 'utf8', shell: process.platform === 'win32' }).stdout.trim();
const gen = spawnSync('codex', ['app-server', 'generate-ts', '--out', tmp], {
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
if (gen.status !== 0) process.exit(gen.status ?? 1);

const seen = new Set();
const queue = ROOTS.map((r) => `${r}.ts`);
while (queue.length) {
  const rel = queue.shift();
  if (seen.has(rel)) continue;
  seen.add(rel);
  const text = fs.readFileSync(path.join(tmp, rel), 'utf8');
  for (const m of text.matchAll(/from\s+"(\.[^"]+)"/g)) {
    queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1])) + '.ts');
  }
}
fs.rmSync(dest, { recursive: true, force: true });
for (const rel of [...seen].sort()) {
  const out = path.join(dest, rel);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.copyFileSync(path.join(tmp, rel), out);
}
fs.writeFileSync(path.join(dest, 'VERSION'), `${version}\n`);
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`${seen.size} protocol files from ${version} -> ${dest}`);
