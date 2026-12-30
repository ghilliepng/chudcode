// Stands in for Chud Code in the gate's live test, as a process of its own that can close or be killed.
//   node app.cjs <json: files, dir, runDir, gaming>
import { GateRig, type GateFiles } from './heavyGate';

const o = JSON.parse(process.argv[2]!) as { files: GateFiles; dir: string; runDir: string; gaming: boolean };
const rig = new GateRig(o.files, o.gaming, o);
const tell = () => process.send?.({ status: rig.service.status(), log: rig.log });

process.on('message', (m: { bash?: string; cwd?: string; chat?: string; close?: boolean }) => {
  if (m.bash) {
    const c = rig.bash(m.chat!, m.cwd!, m.bash);
    process.send?.({ pid: c.child.pid });
  }
  if (m.close) {
    rig.service.stop();
    setTimeout(() => process.exit(0), 300);
  }
});
void rig.service.start().then(() => {
  process.send?.({ ready: true });
  setInterval(tell, 50);
});
