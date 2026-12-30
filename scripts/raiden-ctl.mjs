#!/usr/bin/env node
// Same-PC client for the opt-in ChatGPT Dot local control bridge (the file name is kept for existing clients). Credentials never enter argv/stdout.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const command = process.argv[2];
const readRoutes = { projects: '/v1/projects', threads: '/v1/threads', models: '/v1/models' };
const writeRoutes = { create: '/v1/threads', send: '/v1/send', 'roadmap-start': '/v1/roadmap/start' };
const idRe = /^[A-Za-z0-9_-]{1,128}$/;
const taskIdRe = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
let requestId;
try {
  let route = readRoutes[command];
  let body;
  if (command === 'thread') {
    const id = process.argv[3];
    if (!idRe.test(id || '')) throw new Error('Specify an exact thread ID.');
    route = '/v1/threads/' + id;
  } else if (command === 'roadmap-tasks') {
    const projectId = process.argv[3];
    if (!idRe.test(projectId || '')) throw new Error('Specify an exact project ID.');
    route = '/v1/roadmap/projects/' + projectId + '/tasks';
  } else if (command === 'roadmap-task') {
    const projectId = process.argv[3];
    const taskId = process.argv[4];
    if (!idRe.test(projectId || '')) throw new Error('Specify an exact project ID.');
    if (!taskIdRe.test(taskId || '')) throw new Error('Specify an exact roadmap task ID.');
    route = '/v1/roadmap/projects/' + projectId + '/tasks/' + encodeURIComponent(taskId);
  }
  if (Object.hasOwn(writeRoutes, command)) {
    route = writeRoutes[command];
    body = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Supply a JSON object on stdin.');
    requestId = body.requestId || crypto.randomUUID();
    body.requestId = requestId;
    if (command === 'send' && body.imagePaths !== undefined) {
      if (!Array.isArray(body.imagePaths) || body.imagePaths.length > 4 || body.images !== undefined) throw new Error('Supply up to four imagePaths or inline images, not both.');
      let total = 0;
      body.images = body.imagePaths.map(filename => {
        if (typeof filename !== 'string' || !path.isAbsolute(filename) || /^\\/.test(filename)) throw new Error('Use explicit local image file paths.');
        const st = fs.statSync(filename);
        total += st.size;
        if (!st.isFile() || total > 12 * 1024 * 1024) throw new Error('Images must be files up to 12 MiB total.');
        return { name: path.basename(filename), base64Data: fs.readFileSync(filename).toString('base64') };
      });
      delete body.imagePaths;
    }
  }
  if (!route || !String(route).startsWith('/v1/')) throw new Error('Commands: projects, threads, thread ID, models, roadmap-tasks PROJECT_ID, roadmap-task PROJECT_ID TASK_ID, create, send, roadmap-start.');
  const dataDir = process.env.CHUD_RAIDEN_DATA_DIR || path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'ChudCode');
  let config;
  try { config = JSON.parse(fs.readFileSync(path.join(dataDir, 'raiden-control.json'), 'utf8')); }
  catch { throw new Error('ChatGPT Dot local control is not running. Enable it in Chudcode Settings > Remote Control.'); }
  if (config.version !== 1 || !Number.isInteger(config.port) || config.port <= 0 || config.port > 65535 || !/^[0-9a-f]{64}$/.test(config.token || '')) throw new Error('Local connection descriptor is invalid.');
  const response = await fetch('http://127.0.0.1:' + config.port + route, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + config.token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(60_000),
  });
  const result = await response.json();
  console.log(JSON.stringify({ ...result, ...(requestId ? { requestId } : {}) }));
  if (!response.ok || !result.ok) process.exitCode = 1;
} catch (error) {
  // Never print the credential or exception stack; fetch failure may be an uncertain mutation.
  const inspectTarget = command === 'roadmap-start' ? 'roadmap task' : 'target thread';
  console.log(JSON.stringify({ ok: false, error: requestId ? `Request failed or timed out. Check the ${inspectTarget} before retrying; reuse the original requestId only within the same running bridge.` : String(error.message || 'Request failed.'), ...(requestId ? { requestId } : {}) }));
  process.exitCode = 1;
}
