import React, { useEffect, useState } from 'react';
import { CheckCircle2, Clock, Loader2, AlertCircle, ArrowUpRight } from 'lucide-react';
import { readReviewTask, reviewStatusFor } from './reviewStatus';

interface Props {
  projectId: string;
  taskId: string;
  workerId: string;
  workerRunning: boolean;
  activeReviewerIds: readonly string[];
  collaborative: boolean;
  onOpenReview: (id: string) => void;
}

const labels = { waiting: 'Waiting on review', reviewing: 'Reviewing', passed: 'Review passed', changes: 'Changes requested', blocked: 'Review blocked', fixing: 'Fixing review findings' } as const;

/** Pure UI: reads the roadmap and listens for changes, never creates or sends chat messages. */
export const ReviewStatusCard = React.memo(function ReviewStatusCard({ projectId, taskId, workerId, workerRunning, activeReviewerIds, collaborative, onOpenReview }: Props) {
  const [task, setTask] = useState<ReturnType<typeof readReviewTask>>();
  useEffect(() => {
    let active = true;
    let latest = 0;
    let lastRaw: string | null | undefined;
    const read = async () => {
      const ticket = ++latest;
      try {
        const result = await window.commandDeck.roadmapRead(projectId);
        if (!active || ticket !== latest || result.contents === lastRaw) return;
        lastRaw = result.contents;
        setTask(readReviewTask(result.contents, taskId));
      } catch { /* the next event or poll can retry */ }
    };
    const unsubscribe = window.commandDeck.onStreamEvent(event => {
      if (event.type === 'roadmap-changed' && event.projectId === projectId) void read();
    });
    void read();
    const timer = window.setInterval(read, 5000);
    return () => { active = false; window.clearInterval(timer); unsubscribe(); };
  }, [projectId, taskId]);
  const status = reviewStatusFor(task, workerId, collaborative, workerRunning, activeReviewerIds);
  if (!status) return null;
  const Icon = status.kind === 'passed' ? CheckCircle2 : (status.kind === 'reviewing' || status.kind === 'fixing') ? Loader2 : status.kind === 'waiting' ? Clock : AlertCircle;
  return (
    <div className="my-3 flex items-center gap-3 px-3 py-2.5 rounded-xl border" role="status"
      style={{ backgroundColor: 'color-mix(in srgb, var(--accent) 8%, transparent)', borderColor: 'color-mix(in srgb, var(--accent) 28%, transparent)' }}>
      <Icon className={'w-4 h-4 shrink-0 ' + ((status.kind === 'reviewing' || status.kind === 'fixing') ? 'animate-spin' : '')} style={{ color: 'var(--accent)' }} />
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium text-white">{labels[status.kind]}</div>
        {status.detail && <div className="text-[11.5px] text-slate-400 break-words">{status.detail}</div>}
      </div>
      {status.reviewThreadId && <button type="button" className="inline-flex items-center gap-1 shrink-0 text-[11.5px] rounded-md px-2 py-1 hover:bg-white/[0.08] text-white"
        onClick={() => onOpenReview(status.reviewThreadId!)}>Open review <ArrowUpRight className="w-3 h-3" style={{ color: 'var(--accent)' }} /></button>}
    </div>
  );
});
