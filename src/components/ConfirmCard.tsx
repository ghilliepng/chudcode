import React, { useEffect, useState } from 'react';
import {
  Check,
  ClipboardCheck,
  FileEdit,
  HelpCircle,
  MessageSquare,
  ShieldAlert,
  Terminal,
  X,
} from 'lucide-react';
import type { ConfirmationDecision, PendingConfirmationRequest } from '../../shared/types';

interface Props {
  request: PendingConfirmationRequest;
  onRespond: (decision: ConfirmationDecision) => void;
}

export const ConfirmCard: React.FC<Props> = ({ request, onRespond }) => {
  const [denyOpen, setDenyOpen] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [selectedAnswers, setSelectedAnswers] = useState<Record<string, string[]>>({});
  const [customAnswers, setCustomAnswers] = useState<Record<string, string>>({});

  // Reset local form state whenever a new confirmation request arrives
  useEffect(() => {
    setDenyOpen(false);
    setFeedback('');
    setSelectedAnswers({});
    setCustomAnswers({});
  }, [request.id]);

  const submitDecision = (
    action: 'allow' | 'allow_always' | 'deny',
    extra?: Partial<ConfirmationDecision>
  ) => {
    onRespond({
      requestId: request.id,
      sessionId: request.sessionId,
      action,
      ...extra,
    });
  };

  // Interactive AskUserQuestion Card
  if (request.kind === 'question' && request.questions && request.questions.length > 0) {
    const toggleOption = (qText: string, label: string, multi: boolean) => {
      setSelectedAnswers((prev) => {
        const cur = prev[qText] || [];
        if (multi) {
          return {
            ...prev,
            [qText]: cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label],
          };
        }
        return { ...prev, [qText]: [label] };
      });
    };

    const handleSubmitAnswers = () => {
      const answers: Record<string, string> = {};
      for (const q of request.questions || []) {
        const chosen = [...(selectedAnswers[q.question] || [])];
        const custom = (customAnswers[q.question] || '').trim();
        if (custom) chosen.push(custom);
        if (chosen.length > 0) {
          answers[q.question] = chosen.join(', ');
        }
      }
      submitDecision('allow', { answers });
    };

    const hasAnyAnswer = (request.questions || []).some((q) => {
      const chosen = selectedAnswers[q.question] || [];
      const custom = (customAnswers[q.question] || '').trim();
      return chosen.length > 0 || Boolean(custom);
    });

    return (
      <div className="chat-column-width mb-2.5 rounded-2xl border border-amber-400/35 bg-card/95 shadow-2xl backdrop-blur-xl overflow-hidden">
        <div className="px-4 py-2.5 border-b border-white/[0.08] bg-amber-500/[0.08] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <HelpCircle className="w-4 h-4 text-amber-400 shrink-0" />
            <span className="text-[13px] font-semibold text-amber-100 truncate">
              {request.title}
            </span>
          </div>
          <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-400/30 shrink-0">
            Input needed
          </span>
        </div>

        <div className="px-4 py-3 space-y-4 max-h-[340px] overflow-y-auto">
          {request.questions.map((q, qi) => {
            const picked = selectedAnswers[q.question] || [];
            return (
              <div key={`${qi}-${q.question}`} className="space-y-2">
                <div className="flex items-center gap-2">
                  {q.header && (
                    <span className="text-[10.5px] uppercase tracking-wider font-semibold px-1.5 py-0.5 rounded bg-white/[0.08] text-slate-300">
                      {q.header}
                    </span>
                  )}
                  <p className="text-[13.5px] font-medium text-white">{q.question}</p>
                </div>

                {q.options.length > 0 && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                    {q.options.map((opt) => {
                      const active = picked.includes(opt.label);
                      return (
                        <button
                          key={opt.label}
                          type="button"
                          onClick={() => toggleOption(q.question, opt.label, Boolean(q.multiSelect))}
                          className={`text-left px-3 py-2 rounded-xl border transition-colors ${
                            active
                              ? 'border-amber-400/60 bg-amber-500/15 text-white'
                              : 'border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.07] text-slate-200'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[13px] font-medium">{opt.label}</span>
                            {active && <Check className="w-3.5 h-3.5 text-amber-300 shrink-0" />}
                          </div>
                          {opt.description && (
                            <p className="text-[11.5px] text-slate-400 mt-0.5 leading-snug">
                              {opt.description}
                            </p>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}

                <input
                  value={customAnswers[q.question] || ''}
                  onChange={(e) =>
                    setCustomAnswers((prev) => ({ ...prev, [q.question]: e.target.value }))
                  }
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && hasAnyAnswer) {
                      e.preventDefault();
                      handleSubmitAnswers();
                    }
                  }}
                  placeholder="Or type a custom answer..."
                  className="w-full bg-white/[0.04] border border-white/[0.1] rounded-lg px-3 py-1.5 text-[12.5px] text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-amber-400/50"
                />
              </div>
            );
          })}
        </div>

        <div className="px-4 py-2.5 border-t border-white/[0.08] bg-black/25 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => submitDecision('deny', { feedback: 'User skipped the question.' })}
            className="px-3 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-[12.5px] text-slate-300"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!hasAnyAnswer}
            onClick={handleSubmitAnswers}
            style={{ backgroundColor: 'var(--accent)' }}
            className="px-3.5 py-1.5 rounded-lg text-[12.5px] font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-40"
          >
            Submit Answer
          </button>
        </div>
      </div>
    );
  }

  // Plan Approval Card (ExitPlanMode)
  if (request.kind === 'plan') {
    return (
      <div className="chat-column-width mb-2.5 rounded-2xl border border-brand-400/35 bg-card/95 shadow-2xl backdrop-blur-xl overflow-hidden">
        <div className="px-4 py-2.5 border-b border-white/[0.08] bg-brand-500/[0.08] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <ClipboardCheck className="w-4 h-4 text-brand-400 shrink-0" />
            <span className="text-[13px] font-semibold text-brand-100 truncate">
              {request.title}
            </span>
          </div>
          <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-brand-500/20 text-brand-300 border border-brand-400/30 shrink-0">
            Plan review
          </span>
        </div>

        <div className="px-4 py-3 space-y-2.5">
          {request.description && (
            <p className="text-[12.5px] text-slate-300 leading-relaxed">{request.description}</p>
          )}
          <input
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && feedback.trim()) {
                e.preventDefault();
                submitDecision('deny', { feedback: feedback.trim() });
              }
            }}
            placeholder="Optional: tell Claude what to change in the plan instead..."
            className="w-full bg-white/[0.04] border border-white/[0.1] rounded-lg px-3 py-1.5 text-[12.5px] text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-brand-400/50"
          />
        </div>

        <div className="px-4 py-2.5 border-t border-white/[0.08] bg-black/25 flex items-center justify-end gap-2 flex-wrap">
          <button
            type="button"
            onClick={() =>
              submitDecision('deny', {
                feedback: feedback.trim() || 'Keep refining the plan before making changes.',
              })
            }
            className="px-3 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-[12.5px] text-slate-300"
          >
            {feedback.trim() ? 'Send Feedback' : 'Keep Planning'}
          </button>
          {request.hasAlwaysOption && (
            <button
              type="button"
              onClick={() => submitDecision('allow_always')}
              className="px-3 py-1.5 rounded-lg bg-white/[0.09] hover:bg-white/[0.16] border border-white/[0.12] text-[12.5px] text-slate-100"
            >
              {request.alwaysLabel || 'Approve & Accept Edits'}
            </button>
          )}
          <button
            type="button"
            onClick={() => submitDecision('allow')}
            style={{ backgroundColor: 'var(--accent)' }}
            className="px-3.5 py-1.5 rounded-lg text-[12.5px] font-semibold text-primary-foreground hover:opacity-90"
          >
            Approve Plan
          </button>
        </div>
      </div>
    );
  }

  // Standard Tool / Command / Edit Confirmation Card
  const Icon =
    request.toolName === 'Bash' || request.command
      ? Terminal
      : request.toolName === 'Edit' || request.toolName === 'Write' || request.toolName === 'MultiEdit'
        ? FileEdit
        : ShieldAlert;

  return (
    <div className="chat-column-width mb-2.5 rounded-2xl border border-amber-400/35 bg-card/95 shadow-2xl backdrop-blur-xl overflow-hidden">
      {/* Header */}
      <div className="px-4 py-2.5 border-b border-white/[0.08] bg-amber-500/[0.08] flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Icon className="w-4 h-4 text-amber-400 shrink-0" />
          <span className="text-[13px] font-semibold text-amber-100 truncate">{request.title}</span>
          <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-white/[0.07] text-slate-300 shrink-0">
            {request.displayName}
          </span>
        </div>
        <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-400/30 shrink-0">
          Confirm
        </span>
      </div>

      {/* Body Preview */}
      <div className="px-4 py-3 space-y-2 max-h-[260px] overflow-y-auto">
        {request.description && (
          <p className="text-[12.5px] text-slate-300 leading-snug">{request.description}</p>
        )}
        {request.decisionReason && request.decisionReason !== request.description && (
          <p className="text-[11.5px] text-amber-200/80">{request.decisionReason}</p>
        )}

        {request.filePath && (
          <div className="text-[11.5px] font-mono text-slate-400 truncate" title={request.filePath}>
            {request.filePath}
          </div>
        )}

        {request.command && (
          <pre className="rounded-xl bg-black/50 border border-white/[0.08] px-3 py-2 text-[12px] font-mono text-emerald-200 whitespace-pre-wrap break-all overflow-x-auto">
            $ {request.command}
          </pre>
        )}

        {request.diffPreview && (
          <div className="rounded-xl bg-black/50 border border-white/[0.08] overflow-hidden text-[11.5px] font-mono">
            {request.diffPreview.oldText && (
              <pre className="px-3 py-2 bg-rose-500/[0.09] text-rose-200 whitespace-pre-wrap break-all border-b border-white/[0.06] max-h-28 overflow-auto">
                {request.diffPreview.oldText}
              </pre>
            )}
            {request.diffPreview.newText && (
              <pre className="px-3 py-2 bg-emerald-500/[0.09] text-emerald-200 whitespace-pre-wrap break-all max-h-32 overflow-auto">
                {request.diffPreview.newText}
              </pre>
            )}
          </div>
        )}

        {request.inputPreview && (
          <pre className="rounded-xl bg-black/50 border border-white/[0.08] px-3 py-2 text-[11.5px] font-mono text-slate-300 whitespace-pre-wrap break-all max-h-36 overflow-auto">
            {request.inputPreview}
          </pre>
        )}

        {denyOpen && (
          <div className="pt-1 flex items-center gap-2">
            <input
              autoFocus
              value={feedback}
              onChange={(e) => setFeedback(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  submitDecision('deny', { feedback: feedback.trim() || undefined });
                }
              }}
              placeholder="Tell Claude what to do instead (optional)..."
              className="flex-1 bg-white/[0.05] border border-rose-400/40 rounded-lg px-3 py-1.5 text-[12.5px] text-slate-100 placeholder:text-slate-500 focus:outline-none"
            />
            <button
              type="button"
              onClick={() => submitDecision('deny', { feedback: feedback.trim() || undefined })}
              className="px-3 py-1.5 rounded-lg bg-rose-500/25 hover:bg-rose-500/35 border border-rose-400/40 text-[12px] font-medium text-rose-100"
            >
              Confirm Deny
            </button>
          </div>
        )}
      </div>

      {/* Action Footer */}
      <div className="px-4 py-2.5 border-t border-white/[0.08] bg-black/25 flex items-center justify-between gap-2 flex-wrap">
        <button
          type="button"
          onClick={() => setDenyOpen((v) => !v)}
          className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg hover:bg-white/[0.07] text-[12px] text-slate-400 hover:text-slate-200"
          title="Deny and explain what to do instead"
        >
          <MessageSquare className="w-3.5 h-3.5" />
          <span>Deny with note</span>
        </button>

        <div className="flex items-center gap-2 flex-wrap">
          {request.acpOptions && request.acpOptions.length > 0 ? (
            <>
              <button
                type="button"
                onClick={() => submitDecision('deny')}
                className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-white/[0.06] hover:bg-rose-500/20 text-[12.5px] text-slate-300 hover:text-rose-200"
              >
                <X className="w-3.5 h-3.5" />
                <span>Deny</span>
              </button>
              {request.acpOptions
                .filter((o) => !o.kind.includes('reject'))
                .map((opt, idx) => (
                  <button
                    key={opt.optionId}
                    type="button"
                    onClick={() =>
                      submitDecision(opt.kind.includes('always') ? 'allow_always' : 'allow', {
                        acpOptionId: opt.optionId,
                      })
                    }
                    style={idx === 0 ? { backgroundColor: 'var(--accent)' } : undefined}
                    className={
                      idx === 0
                        ? 'px-3.5 py-1.5 rounded-lg text-[12.5px] font-semibold text-primary-foreground hover:opacity-90'
                        : 'px-3 py-1.5 rounded-lg bg-white/[0.09] hover:bg-white/[0.16] border border-white/[0.12] text-[12.5px] text-slate-100'
                    }
                  >
                    {opt.name}
                  </button>
                ))}
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => submitDecision('deny')}
                className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-white/[0.06] hover:bg-rose-500/20 text-[12.5px] text-slate-300 hover:text-rose-200"
              >
                <X className="w-3.5 h-3.5" />
                <span>Deny</span>
              </button>
              {request.hasAlwaysOption && (
                <button
                  type="button"
                  onClick={() => submitDecision('allow_always')}
                  className="px-3 py-1.5 rounded-lg bg-white/[0.09] hover:bg-white/[0.16] border border-white/[0.12] text-[12.5px] text-slate-100"
                >
                  {request.alwaysLabel || 'Always allow'}
                </button>
              )}
              <button
                type="button"
                onClick={() => submitDecision('allow')}
                style={{ backgroundColor: 'var(--accent)' }}
                className="flex items-center gap-1 px-3.5 py-1.5 rounded-lg text-[12.5px] font-semibold text-primary-foreground hover:opacity-90"
              >
                <Check className="w-3.5 h-3.5" />
                <span>Allow</span>
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
