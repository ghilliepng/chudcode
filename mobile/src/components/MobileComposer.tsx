import React, { useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  Eraser,
  Image as ImageIcon,
  ListPlus,
  Loader2,
  Minimize2,
  Paperclip,
  Send,
  SlidersHorizontal,
  Square,
  X,
} from 'lucide-react';
import type {
  ChatFileAttachment,
  EffortLevel,
  PermissionMode,
  ProjectCommandItem,
  ProviderId,
  ProviderStatus,
} from '../../../shared/types';
import { filterModelOptions } from '../../../shared/providerAvailability';

export interface MobileQueuedItem {
  id: string;
  prompt: string;
  attachments?: ChatFileAttachment[];
  provider: ProviderId;
  model: string;
  effort: EffortLevel;
  permissionMode: PermissionMode;
}

interface Props {
  isRunning: boolean;
  sending: boolean;
  uploadingAttachment: boolean;
  attachments: (ChatFileAttachment & { localPreview?: string })[];
  queuedMessages: MobileQueuedItem[];
  commands: ProjectCommandItem[];
  selectedProvider: ProviderId;
  selectedModel: string;
  selectedEffort: EffortLevel;
  selectedPerm: PermissionMode;
  ollamaModels: string[];
  providerStatuses: ProviderStatus[];
  onChangeModel: (provider: ProviderId, model: string) => void;
  onChangeEffort: (effort: EffortLevel) => void;
  onChangePerm: (perm: PermissionMode) => void;
  onPickFiles: (files: FileList) => void;
  onRemoveAttachment: (path: string) => void;
  /** Resolves true when the message was sent or queued, false when it failed (the text stays). */
  onSubmit: (promptText: string) => Promise<boolean>;
  sendError?: string | null;
  onDismissSendError?: () => void;
  onStop: () => void;
  onSendQueuedNow: (queueId: string) => void;
  onRemoveQueued: (queueId: string) => void;
  onClearQueue: () => void;
  onCompact: () => void;
  onClearChat: () => void;
}

const MODEL_CHOICES: { provider: ProviderId; model: string; label: string }[] = [
  { provider: 'claude', model: 'claude-opus-5-6', label: 'Claude Opus 5.6' },
  { provider: 'claude', model: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6' },
  { provider: 'claude', model: 'claude-fable-5-2', label: 'Claude Fable 5.2' },
  { provider: 'claude', model: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
  { provider: 'claude', model: 'claude-opus-5-5', label: 'Claude Opus 5.5 (older)' },
  { provider: 'claude', model: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (older)' },
  { provider: 'antigravity', model: 'gemini-4-neon', label: 'Gemini 4 Neon' },
  { provider: 'antigravity', model: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
  { provider: 'antigravity', model: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
];

const EFFORT_CHOICES: { value: EffortLevel; label: string }[] = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Med' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'XHigh' },
];

const PERM_CHOICES: { value: PermissionMode; label: string }[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'acceptEdits', label: 'Edits' },
  { value: 'manual', label: 'Ask' },
  { value: 'plan', label: 'Plan' },
];

export const MobileComposer: React.FC<Props> = React.memo(({
  isRunning,
  sending,
  uploadingAttachment,
  attachments,
  queuedMessages,
  commands,
  selectedProvider,
  selectedModel,
  selectedEffort,
  selectedPerm,
  ollamaModels,
  providerStatuses,
  onChangeModel,
  onChangeEffort,
  onChangePerm,
  onPickFiles,
  onRemoveAttachment,
  onSubmit,
  sendError,
  onDismissSendError,
  onStop,
  onSendQueuedNow,
  onRemoveQueued,
  onClearQueue,
  onCompact,
  onClearChat,
}) => {
  // Keep typing state local to MobileComposer so keystrokes NEVER re-render the chat message list
  const [prompt, setPrompt] = useState('');
  const [showOptions, setShowOptions] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const submittingRef = useRef(false);

  const submitNow = async () => {
    const text = prompt.trim();
    if (!text && attachments.length === 0) return;
    // Enter during a send is ignored (the text stays where it is).
    if (submittingRef.current || sending) return;
    submittingRef.current = true;
    try {
      const ok = await onSubmit(text);
      // Cleared only after the send went through; a failed one keeps the text (and the parent keeps the attachments).
      if (ok) setPrompt((cur) => (cur.trim() === text ? '' : cur));
    } finally {
      submittingRef.current = false;
    }
  };

  const modelChoices = useMemo(
    () =>
      filterModelOptions(
        [
          ...MODEL_CHOICES,
          ...ollamaModels.map((m) => ({
            provider: 'ollama' as ProviderId,
            model: m,
            label: `Qwen · ${m}`,
          })),
        ],
        providerStatuses,
        { provider: selectedProvider, model: selectedModel }
      ),
    [ollamaModels, providerStatuses, selectedProvider, selectedModel]
  );

  // Live slash-command suggestions when typing `/` at start of prompt
  const slashSuggestions = useMemo(() => {
    const trimmed = prompt.trimStart();
    if (!trimmed.startsWith('/') || trimmed.includes(' ')) return [];
    const needle = trimmed.slice(1).toLowerCase();
    const builtins: ProjectCommandItem[] = [
      { name: 'compact', description: 'Summarize & compress context window', source: 'builtin' },
      { name: 'clear', description: 'Clear messages in this session', source: 'builtin' },
    ];
    const merged = [...builtins];
    for (const c of commands) {
      if (!merged.some((b) => b.name === c.name)) merged.push(c);
    }
    return merged.filter((c) => c.name.toLowerCase().includes(needle)).slice(0, 6);
  }, [prompt, commands]);

  const canSend = Boolean(prompt.trim() || attachments.length > 0);

  return (
    <div className="space-y-2">
      {sendError && (
        <div role="alert" className="flex items-start gap-2 rounded-xl border border-red-400/30 bg-red-500/15 px-3 py-2 text-[12px] text-red-200">
          <span className="min-w-0 flex-1 break-words">{sendError}</span>
          {onDismissSendError && (
            <button type="button" onClick={onDismissSendError} className="shrink-0 text-red-300 active:text-white" aria-label="Dismiss error">
              ✕
            </button>
          )}
        </div>
      )}
      {/* Queued Messages Strip with Send Now */}
      {queuedMessages.length > 0 && (
        <div className="rounded-xl border border-white/[0.11] bg-black/55 px-2.5 py-2 space-y-1.5">
          <div className="flex items-center justify-between text-[11px] text-slate-400">
            <span className="flex items-center gap-1.5 font-medium text-sky-300">
              <ListPlus className="w-3.5 h-3.5" />
              <span>Queued ({queuedMessages.length})</span>
            </span>
            <button
              type="button"
              onClick={onClearQueue}
              className="text-slate-400 active:text-white text-[11px]"
            >
              Clear all
            </button>
          </div>
          <div className="space-y-1 max-h-24 overflow-y-auto">
            {queuedMessages.map((qm, idx) => (
              <div
                key={qm.id}
                className="flex items-center justify-between gap-1.5 px-2 py-1 rounded-lg bg-white/[0.05] text-[12px] text-slate-200"
              >
                <span className="truncate flex-1">
                  <span className="text-slate-500 font-mono mr-1">{idx + 1}.</span>
                  {qm.prompt || `(${qm.attachments?.length || 0} attachment)`}
                </span>
                <button
                  type="button"
                  onClick={() => onSendQueuedNow(qm.id)}
                  className="flex items-center gap-0.5 px-2 py-0.5 rounded bg-sky-500/20 active:bg-sky-500/40 border border-sky-400/35 text-[10.5px] font-medium text-sky-200 shrink-0"
                >
                  <ArrowUp className="w-3 h-3" />
                  <span>Send now</span>
                </button>
                <button
                  type="button"
                  onClick={() => onRemoveQueued(qm.id)}
                  className="p-0.5 text-slate-400 active:text-white shrink-0"
                  aria-label="Remove queued message"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Slash Command Popover */}
      {slashSuggestions.length > 0 && (
        <div className="rounded-xl border border-white/[0.12] bg-[#161a26] shadow-2xl overflow-hidden">
          {slashSuggestions.map((cmd) => (
            <button
              key={cmd.name}
              type="button"
              onClick={() => {
                if (cmd.name === 'compact') {
                  setPrompt('');
                  onCompact();
                } else if (cmd.name === 'clear') {
                  setPrompt('');
                  onClearChat();
                } else {
                  setPrompt(`/${cmd.name} `);
                }
              }}
              className="w-full px-3 py-2 text-left flex items-center justify-between gap-2 border-b last:border-b-0 border-white/[0.06] active:bg-white/[0.08]"
            >
              <span className="font-mono text-[12.5px] text-sky-300 shrink-0">/{cmd.name}</span>
              <span className="text-[11.5px] text-slate-400 truncate">{cmd.description}</span>
            </button>
          ))}
        </div>
      )}

      {/* Pending Attachments Strip */}
      {attachments.length > 0 && (
        <div className="flex items-center gap-2 overflow-x-auto pb-0.5">
          {attachments.map((att) => (
            <div
              key={att.path}
              className="flex items-center gap-1.5 pl-1.5 pr-2 py-1 rounded-xl bg-white/[0.07] border border-white/[0.1] shrink-0 max-w-[180px]"
            >
              {att.localPreview ? (
                <img
                  src={att.localPreview}
                  alt={att.name}
                  className="w-7 h-7 rounded-lg object-cover shrink-0"
                />
              ) : (
                <ImageIcon className="w-4 h-4 text-sky-300 shrink-0" />
              )}
              <span className="text-[11.5px] text-slate-200 truncate">{att.name}</span>
              <button
                type="button"
                onClick={() => onRemoveAttachment(att.path)}
                className="p-0.5 text-slate-400 active:text-white shrink-0"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Expandable Model / Effort / Permission / Quick Actions Tray */}
      {showOptions && (
        <div className="p-2.5 rounded-xl bg-black/45 border border-white/[0.09] space-y-2.5 text-[12px]">
          <div className="flex items-center gap-2">
            <span className="text-slate-400 w-12 shrink-0">Model</span>
            <select
              value={`${selectedProvider}::${selectedModel}`}
              onChange={(e) => {
                const [prov, ...rest] = e.target.value.split('::');
                onChangeModel(prov as ProviderId, rest.join('::'));
              }}
              className="flex-1 bg-[#171b26] border border-white/15 rounded-lg px-2.5 py-1.5 text-white text-[12.5px]"
            >
              {modelChoices.map((c) => (
                <option key={`${c.provider}::${c.model}`} value={`${c.provider}::${c.model}`}>
                  {c.label}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center gap-2">
            <span className="text-slate-400 w-12 shrink-0">Effort</span>
            <div className="flex-1 grid grid-cols-4 gap-1">
              {EFFORT_CHOICES.map((ef) => (
                <button
                  key={ef.value}
                  type="button"
                  onClick={() => onChangeEffort(ef.value)}
                  className={`py-1 rounded-lg text-[11.5px] font-medium border ${
                    selectedEffort === ef.value
                      ? 'bg-sky-500/20 border-sky-400/50 text-sky-100'
                      : 'bg-white/[0.04] border-white/[0.08] text-slate-400'
                  }`}
                >
                  {ef.value === 'xhigh' && selectedProvider === 'claude' ? 'Extra' : ef.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <span className="text-slate-400 w-12 shrink-0">Mode</span>
            <div className="flex-1 grid grid-cols-4 gap-1">
              {PERM_CHOICES.map((p) => (
                <button
                  key={p.value}
                  type="button"
                  onClick={() => onChangePerm(p.value)}
                  className={`py-1 rounded-lg text-[11.5px] font-medium border ${
                    selectedPerm === p.value
                      ? 'bg-sky-500/20 border-sky-400/50 text-sky-100'
                      : 'bg-white/[0.04] border-white/[0.08] text-slate-400'
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-2 pt-0.5">
            <button
              type="button"
              onClick={() => {
                setShowOptions(false);
                onCompact();
              }}
              className="flex-1 flex items-center justify-center gap-1.5 py-1.5 rounded-lg bg-white/[0.06] border border-white/[0.09] text-[12px] text-slate-200 active:bg-white/[0.12]"
            >
              <Minimize2 className="w-3.5 h-3.5 text-sky-300" />
              <span>/compact</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setShowOptions(false);
                onClearChat();
              }}
              className="flex-1 flex items-center justify-center gap-1.5 py-1.5 rounded-lg bg-white/[0.06] border border-white/[0.09] text-[12px] text-slate-200 active:bg-white/[0.12]"
            >
              <Eraser className="w-3.5 h-3.5 text-amber-300" />
              <span>/clear</span>
            </button>
          </div>
        </div>
      )}

      {/* Main Input Row */}
      <div className="flex items-end gap-1.5">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept="image/*,.txt,.md,.json,.log,.ts,.tsx,.js,.py,.cs"
          className="hidden"
          onChange={(e) => {
            if (e.target.files && e.target.files.length > 0) {
              onPickFiles(e.target.files);
              e.target.value = '';
            }
          }}
        />

        <button
          type="button"
          onClick={() => setShowOptions((v) => !v)}
          className={`p-2.5 rounded-xl border transition-colors shrink-0 ${
            showOptions
              ? 'bg-sky-500/20 border-sky-400/40 text-sky-300'
              : 'bg-white/[0.05] border-white/[0.09] text-slate-300'
          }`}
          aria-label="Model, effort, and permissions"
        >
          <SlidersHorizontal className="w-4 h-4" />
        </button>

        <button
          type="button"
          disabled={uploadingAttachment}
          onClick={() => fileInputRef.current?.click()}
          className="p-2.5 rounded-xl border bg-white/[0.05] border-white/[0.09] text-slate-300 active:bg-white/[0.12] shrink-0 disabled:opacity-40"
          aria-label="Attach photo or file"
        >
          {uploadingAttachment ? (
            <Loader2 className="w-4 h-4 animate-spin text-sky-400" />
          ) : (
            <Paperclip className="w-4 h-4" />
          )}
        </button>

        <textarea
          rows={1}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              if (canSend) void submitNow();
            }
          }}
          placeholder={
            isRunning ? 'Queue follow-up message…' : 'Message Chud Code… (or /)'
          }
          className="flex-1 max-h-28 min-h-[42px] resize-none rounded-xl bg-white/[0.06] border border-white/[0.11] px-3 py-2.5 text-[16px] leading-snug text-white placeholder:text-slate-500 focus:outline-none focus:border-sky-400/60"
        />

        {isRunning && (
          <button
            type="button"
            onClick={onStop}
            className="p-2.5 rounded-xl bg-rose-500 text-white shrink-0 active:opacity-80"
            aria-label="Stop running turn"
          >
            <Square className="w-4 h-4 fill-current" />
          </button>
        )}

        {(!isRunning || canSend) && (
          <button
            type="button"
            disabled={sending || !canSend}
            onClick={() => void submitNow()}
            style={{ backgroundColor: 'var(--accent)' }}
            className="p-2.5 rounded-xl text-slate-950 shrink-0 disabled:opacity-35 active:opacity-85"
            aria-label={isRunning ? 'Queue message' : 'Send message'}
            title={isRunning ? 'Queue message for next turn' : 'Send message'}
          >
            {sending ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : isRunning ? (
              <ListPlus className="w-4 h-4" />
            ) : (
              <Send className="w-4 h-4" />
            )}
          </button>
        )}
      </div>
    </div>
  );
});
