// @timeout 120
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { git } from '../../electron/roadmap/host';
import { registerStarts, consumeTicket, readLedger, claimReviewRepair } from '../../electron/roadmap/approvals';
import { tick, type WorkerShell, type LaunchInput } from '../../electron/roadmap/runner';
import { DEFAULT_LOAD_LIMITS } from '../../shared/roadmapLoad';
import type { Job } from '../../shared/roadmap';

test('approved internal failures return to same worker, re-review new commit, and stop at PR gate', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'chud-repair-'));
  try {
    const root = join(temp, 'repo'), worker = join(temp, 'worker'), review = join(temp, 'review'), review2 = join(temp, 'review2');
    const approval = join(temp, 'approval.json'), file = join(root, 'ROADMAP.json');
    const author = ['-c', 'user.name=Test', '-c', 'user.email=test@example.org'];
    await git(temp, 'init', '-b', 'main', root);
    await git(root, ...author, 'commit', '--allow-empty', '-m', 'seed');
    const base = await git(root, 'rev-parse', 'HEAD');
    const t: Job = { id:'A', title:'Test', summary:'Test repair', acceptance:['works'], ownedPaths:['feature.txt'],
      resourceProfile:'light', model:'claude-sonnet', verifier:'claude-opus', effort:'low', estimatedQuotaPercent:2, status:'todo', phase:'queued',
      startApproval:{ token:randomUUID(), expiresAt:new Date(Date.now()+86400000).toISOString() } };
    const doc = (task: Job) => JSON.stringify({version:1,milestones:[{tasks:[task]}]});
    await writeFile(file, doc(t));
    await registerStarts(approval, root, doc(t), { ids:['A'], limits:DEFAULT_LOAD_LIMITS, windows:[], quota:{'claude-sonnet':90,'claude-opus':90} });
    await consumeTicket(approval, root, t, 'worker');
    await git(root, 'worktree', 'add', '-b', 'feature/a', worker, base);
    const commit = async (value: string) => {
      await writeFile(join(worker, 'feature.txt'), value);
      await git(worker, 'add', 'feature.txt');
      await git(worker, ...author, 'commit', '-m', value);
      return git(worker, 'rev-parse', 'HEAD');
    };
    const put = async (dir:string, name:string, data:unknown) => writeFile(await git(dir,'rev-parse','--path-format=absolute','--git-path',name),JSON.stringify(data));
    const report = (commit:string) => ({commit,criteria:[{criterion:'works',evidence:'tests',passed:true}],remainingIssues:[]});
    const head = await commit('first');
    await put(worker,'t3-report.json',report(head));
    await git(root, 'worktree', 'add', '--detach', review, head);
    await put(review,'t3-review.json',{commit:head,passed:false,findings:[{severity:'blocking',summary:'Fix delayed loading',detail:'Pending reads look empty',fix:'Show loading state'}]});
    const failed: Job = {...t, linkedThreadId:'worker', reviewThreadId:'review', reviewBase:base, status:'in-progress',phase:'changes requested',report:report(head)};
    await writeFile(file,doc(failed));
    const shells = new Map<string, WorkerShell>([
      ['worker',{projectId:'P',provider:'claude',activity:'completed',worktreePath:worker,roadmapTask:{id:'A',role:'worker'}}],
      ['review',{projectId:'P',provider:'claude',activity:'completed',worktreePath:review,parentId:'worker',roadmapTask:{id:'A',role:'reviewer'}}],
    ]);
    const launches: LaunchInput[] = [], repairs: string[] = [];
    const step = async () => {
      await tick(undefined,[{id:'P',workspaceRoot:root,collaborativePr:true}],async id=>shells.get(id)??null,
        async input=>{launches.push(input)},approval,async()=>({cpu:0,ram:0,diskGB:100,gpu:null,vramMB:null,processes:[],at:new Date().toISOString(),
          load:{cpuPct:0,cpuThreads:16,ram:{typicalGB:1,peakGB:1,totalGB:64},commit:null,gpu:null,seconds:300,at:0}}),
        async()=>{throw Error('Unexpected publish')},async()=>null,undefined,{'claude-sonnet':90,'claude-opus':90},async input=>{
          assert.equal(input.workerId,'worker');assert.match(input.prompt,/Fix delayed loading/);
          repairs.push(input.prompt);shells.get('worker')!.activity='active';
        });
      return JSON.parse(await readFile(file,'utf8')).milestones[0].tasks[0] as Job;
    };
    assert.equal((await step()).phase,'running');
    assert.equal(repairs.length,1);
    assert.equal((await step()).phase,'running');
    assert.equal(repairs.length,1);
    const ledger = await readLedger(approval);
    assert.equal(ledger?.tickets[t.startApproval!.token]?.repairs?.length,1);
    await assert.rejects(claimReviewRepair(approval,root,failed,head,await git(worker,'rev-parse','HEAD^{tree}')),/already attempted/);
    shells.get('worker')!.activity='completed';
    const withoutFix=await step();
    assert.equal(withoutFix.phase,'blocked');assert.match(withoutFix.note||'',/no new source changes/);
    const corrected = await commit('fixed');
    await put(worker,'t3-report.json',report(corrected));
    const verifying = await step();
    assert.equal(verifying.phase,'verifying');assert.equal(launches.length,1);assert.equal(launches[0]?.baseRef,corrected);
    await git(root,'worktree','add','--detach',review2,corrected);
    const reviewerId=verifying.reviewThreadId!;
    shells.set(reviewerId,{projectId:'P',provider:'claude',activity:'completed',worktreePath:review2,parentId:'worker',roadmapTask:{id:'A',role:'reviewer'}});
    await put(review2,'t3-review.json',{commit:corrected,passed:true,findings:[]});
    const passed=await step();
    assert.equal(passed.phase,'ready to merge');assert.equal(passed.reviewedCommit,corrected);assert.equal(passed.pullRequest,undefined);
    assert.equal(repairs.length,1);
    assert.equal(await git(root,'rev-parse','HEAD'),base);
    // An older scheduler cleared its report after a commit changed; the fresh on-disk
    // report already exists. Recover the existing worker without asking it to run again.
    await writeFile(file,doc({...passed,phase:'changes requested',note:'Commit changed. Submit fresh evidence.',
      report:undefined,reviewThreadId:undefined,reviewedCommit:undefined,queueReason:'Conflict with B'}));
    const recovered=await step();
    assert.equal(recovered.phase,'running');assert.equal(recovered.report?.commit,corrected);
    assert.equal(recovered.queueReason,'Conflict with B');assert.equal(repairs.length,1);
    assert.equal((await step()).phase,'verifying');assert.equal(launches.length,2);
    assert.equal(launches[1]?.baseRef,corrected);assert.equal(repairs.length,1);

  } finally { await rm(temp,{recursive:true,force:true}); }
});
