import React from 'react';
import { RefreshCw } from 'lucide-react';
import { useCodexStatus } from './hooks/useCodexStatus';
import { codexStatusProblem } from '../../shared/codex';

/** Settings card for the Codex CLI that runs GPT sessions (`codex app-server`). Never runs commands itself. */
export const CodexSettingsSection: React.FC = () => {
  const { status, refresh } = useCodexStatus();
  const problem = status ? codexStatusProblem(status) : null;
  const signedIn = status && status.state === 'ok' && status.authMode;
  const signInText = !status
    ? 'Checking…'
    : signedIn
      ? `Signed in with ${status.authMode === 'chatgpt' ? 'ChatGPT' : status.authMode === 'apiKey' ? 'an API key' : status.authMode}${
          status.planType ? ` (${status.planType})` : ''
        }`
      : status.state === 'signed_out'
        ? 'Not signed in'
        : '—';

  return (
    <div className="p-3.5 rounded-xl bg-white/[0.03] border border-white/[0.08] space-y-2.5">
      <div className="flex items-center justify-between gap-3">
        <div className="space-y-0.5 min-w-0">
          <div className="font-semibold text-white text-[13px]">GPT (Codex CLI)</div>
          <p className="text-[11.5px] text-slate-400">
            GPT sessions run through OpenAI&apos;s Codex CLI on your ChatGPT plan.
          </p>
        </div>
        <button
          type="button"
          onClick={() => refresh(true)}
          className="shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-white/[0.07] hover:bg-white/[0.12] text-[12px] text-slate-200"
        >
          <RefreshCw className="w-3 h-3" />
          Check again
        </button>
      </div>
      <dl className="grid grid-cols-[auto,1fr] gap-x-4 gap-y-1 text-[12px]">
        <dt className="text-slate-500">CLI path</dt>
        <dd className="text-slate-200 font-mono truncate" title={status?.path}>
          {status?.path || 'Not found'}
        </dd>
        <dt className="text-slate-500">Version</dt>
        <dd className="text-slate-200 font-mono">{status?.version || '—'}</dd>
        <dt className="text-slate-500">Sign-in</dt>
        <dd className="text-slate-200">{signInText}</dd>
        <dt className="text-slate-500">Models</dt>
        <dd className="text-slate-200">{status ? status.models.length : '—'}</dd>
      </dl>
      {problem && (
        <div className="p-2 rounded-md bg-amber-500/15 border border-amber-400/30 text-[12px] text-amber-200">
          {problem.message}
          {problem.fix && (
            <>
              {' '}
              Run this in a terminal: <code className="font-mono">{problem.fix}</code>
            </>
          )}
        </div>
      )}
    </div>
  );
};
