/**
 * Gaming Mode's gate, the process that stops and holds others (rules in heavyKeeper.ts). Plain Node, run
 * with Chud Code's own exe (ELECTRON_RUN_AS_NODE) and apart from the app, so that a busy or crashed app
 * neither slows a chat's commands nor leaves one frozen. It talks to the app over its own stdin and
 * stdout, one JSON object per line; nobody else can reach it.
 *
 *   heavyGate.cjs <native addon>
 */
import { createRequire } from 'node:module';
import { HeavyKeeper, type FromKeeper, type GateNative, type ToKeeper } from './heavyKeeper';

const TICK_MS = 300;

const native = createRequire(__filename)(process.argv[2]!) as GateNative;
const send = (msg: FromKeeper) => {
  if (process.stdout.writable) process.stdout.write(JSON.stringify(msg) + '\n');
};
const keeper = new HeavyKeeper(native, send, () => process.exit(0));
process.stdout.on('error', () => {});

let started = false;
const start = (port: number) => {
  // First what runs already, then what is new. Anything in between is found by both and judged once.
  keeper.sweep();
  if (!native.watch(port, (p) => keeper.seen(p))) process.exit(3);
  started = true;
  send({ t: 'ready' });
  setInterval(() => keeper.tick(), TICK_MS);
};

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d: string) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    const msg = JSON.parse(line) as ToKeeper | { t: 'start'; port: number };
    if (msg.t === 'start') start(msg.port);
    else keeper.handle(msg);
  }
});
const gone = () => {
  if (!started) process.exit(0);
  keeper.appGone();
};
process.stdin.on('end', gone);
process.stdin.on('error', gone);
