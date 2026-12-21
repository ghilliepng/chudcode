// Preloaded into every unit test: no network beyond loopback, and no CLI or terminal launches.
const childProcess = require('node:child_process');
const net = require('node:net');
const path = require('node:path');
const util = require('node:util');

globalThis.fetch = async (url) => {
  throw new Error(`unit tests are offline: fetch(${String(url).slice(0, 120)})`);
};

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = first && typeof first === 'object' ? first.host : typeof args[1] === 'string' ? args[1] : undefined;
  if (host && !LOOPBACK.has(host)) throw new Error(`unit tests are offline: connect to ${host}`);
  return realConnect.apply(this, args);
};

const BLOCKED = /^(claude|agy|codex|qwen|gemini|ollama|wt|cmd|powershell|pwsh|cloudflared|tailscale|blender)(\.(exe|cmd|bat))?$/i;
function guard(command) {
  const name = path.basename(String(command).trim().split(/\s+/)[0] || '');
  if (BLOCKED.test(name) || BLOCKED.test(path.basename(String(command)))) {
    throw new Error(`unit tests must not launch ${path.basename(String(command))}`);
  }
}
for (const fn of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync']) {
  const real = childProcess[fn];
  const wrapped = function (command, ...rest) {
    guard(command);
    return real.call(this, command, ...rest);
  };
  // Keep util.promisify(execFile) resolving to { stdout, stderr }
  const custom = real[util.promisify.custom];
  if (custom) {
    wrapped[util.promisify.custom] = (command, ...rest) => {
      guard(command);
      return custom(command, ...rest);
    };
  }
  childProcess[fn] = wrapped;
}
