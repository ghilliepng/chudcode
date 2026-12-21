import React, { useEffect, useState } from 'react';
import { Mic, Trash2 } from 'lucide-react';
import type { AppSettings } from '../../shared/types';
import {
  DEFAULT_VOCABULARY,
  MAX_VOCABULARY_CHARS,
  VOICE_LANGUAGES,
  VOICE_MODELS,
  cleanVocabulary,
  resolveVoiceSettings,
  type VoiceDictationSettings,
  type VoiceModelKey,
} from '../../shared/voice';
import { dictation, useDictationState } from '../voice/dictation';

function formatMb(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  return `${Math.round(bytes / 1e6)} MB`;
}

/**
 * Names and terms Whisper should expect. Saved when the field loses focus (or Enter), not on
 * every key, since each save writes settings.json.
 */
function VocabularyField({
  value,
  disabled,
  onSave,
}: {
  value: string;
  disabled: boolean;
  onSave: (vocabulary: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const save = () => {
    const clean = cleanVocabulary(draft);
    setDraft(clean);
    if (clean !== value) onSave(clean);
  };
  return (
    <label className={`block space-y-1 ${disabled ? 'opacity-50 pointer-events-none' : ''}`}>
      <span className="block text-[11.5px] text-slate-400">Words it should know</span>
      <input
        type="text"
        value={draft}
        disabled={disabled}
        maxLength={MAX_VOCABULARY_CHARS}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
        }}
        placeholder="Names, places and terms, separated by commas"
        className="w-full bg-white/[0.05] border border-white/10 rounded-md px-2.5 py-1.5 text-[12px] text-white placeholder:text-slate-500"
      />
      <span className="block text-[11px] text-slate-500">
        Whisper spells these the way you write them, which helps with names it mishears. It already
        knows {DEFAULT_VOCABULARY}.
      </span>
    </label>
  );
}

/** Settings › Local CLIs & Privacy: voice dictation. */
export const VoiceDictationCard: React.FC<{
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => Promise<void>;
}> = ({ settings, onUpdateSettings }) => {
  const voice = resolveVoiceSettings(settings.voiceDictation);
  const live = useDictationState();
  const [onDisk, setOnDisk] = useState<Record<string, number> | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const refresh = () => {
    window.commandDeck
      .getVoiceModelStatus()
      .then((list) => setOnDisk(Object.fromEntries(list.map((m) => [m.key, m.downloadedBytes]))))
      .catch(() => setOnDisk({}));
  };
  useEffect(refresh, [live.model.status]);

  const update = (patch: VoiceDictationSettings) =>
    void onUpdateSettings({ voiceDictation: { ...settings.voiceDictation, ...patch } });

  const totalOnDisk = onDisk ? Object.values(onDisk).reduce((a, b) => a + b, 0) : 0;
  const busy = live.phase !== 'idle';

  const toggleRow = (label: string, hint: string, on: boolean, onToggle: () => void, disabled = false) => (
    <div className={`flex items-center justify-between gap-4 ${disabled ? 'opacity-50' : ''}`}>
      <div className="space-y-0.5 min-w-0">
        <div className="font-semibold text-white text-[13px]">{label}</div>
        <p className="text-[11.5px] text-slate-400">{hint}</p>
      </div>
      <button
        type="button"
        role="switch"
        aria-label={label}
        aria-checked={on}
        disabled={disabled}
        onClick={onToggle}
        style={on ? { backgroundColor: 'var(--accent)' } : undefined}
        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
          on ? '' : 'bg-white/[0.14]'
        }`}
      >
        <span
          className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
            on ? 'translate-x-5' : 'translate-x-0.5'
          }`}
        />
      </button>
    </div>
  );

  return (
    <div className="p-3.5 rounded-xl bg-white/[0.03] border border-white/[0.08] space-y-3">
      {toggleRow(
        'Voice dictation',
        'A mic button in the prompt box. Click it or press Ctrl+M to talk, again to stop; or hold Ctrl+M and let go. Your words appear as you speak; Enter stops and sends. Whisper runs on this PC (your GPU), so no audio leaves it.',
        voice.enabled,
        () => update({ enabled: !voice.enabled })
      )}

      <div className={`grid grid-cols-2 gap-3 ${voice.enabled ? '' : 'opacity-50 pointer-events-none'}`}>
        <label className="space-y-1">
          <span className="block text-[11.5px] text-slate-400">Speech model</span>
          <select
            value={voice.model}
            onChange={(e) => update({ model: e.target.value as VoiceModelKey })}
            className="w-full bg-white/[0.05] border border-white/10 rounded-md px-2.5 py-1.5 text-[12px] text-white"
          >
            {Object.values(VOICE_MODELS).map((m) => (
              <option key={m.key} value={m.key}>
                {m.label} (~{m.approxMb} MB)
              </option>
            ))}
          </select>
          <span className="block text-[11px] text-slate-500">{VOICE_MODELS[voice.model].detail}</span>
        </label>
        <label className="space-y-1">
          <span className="block text-[11.5px] text-slate-400">Language you speak</span>
          <select
            value={voice.language}
            onChange={(e) => update({ language: e.target.value })}
            className="w-full bg-white/[0.05] border border-white/10 rounded-md px-2.5 py-1.5 text-[12px] text-white"
          >
            {VOICE_LANGUAGES.map((l) => (
              <option key={l.code} value={l.code}>
                {l.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      <VocabularyField
        value={voice.vocabulary}
        disabled={!voice.enabled}
        onSave={(vocabulary) => update({ vocabulary })}
      />

      <div className={voice.enabled ? '' : 'opacity-50 pointer-events-none'}>
        {toggleRow(
          'Remove ums and ahs',
          'Leaves out filler words (um, uh, erm, hmm) and tidies the punctuation around them.',
          voice.removeFillers,
          () => update({ removeFillers: !voice.removeFillers }),
          !voice.enabled
        )}
      </div>

      <div className={voice.enabled ? '' : 'opacity-50 pointer-events-none'}>
        {toggleRow(
          'Send right after dictating',
          'Sends the prompt as soon as the text is in, without pressing Enter.',
          voice.autoSend,
          () => update({ autoSend: !voice.autoSend }),
          !voice.enabled
        )}
      </div>

      <div className="flex items-center justify-between gap-4 pt-2 border-t border-white/[0.06]">
        <div className="text-[11.5px] text-slate-400 min-w-0 flex items-start gap-2">
          <Mic className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-500" />
          <span>
            {onDisk === null
              ? 'Checking downloaded models…'
              : totalOnDisk > 0
                ? `Downloaded models use ${formatMb(totalOnDisk)} in %APPDATA%\\ChudCode\\voice-models.`
                : `Nothing downloaded yet. The first dictation downloads ${VOICE_MODELS[voice.model].label} once from Hugging Face (about ${VOICE_MODELS[voice.model].approxMb} MB).`}
            {live.model.status === 'ready' && live.model.device && (
              <> Loaded now on the {live.model.device === 'webgpu' ? 'GPU' : 'CPU'}; it unloads after 2 minutes unused.</>
            )}
            {deleteError && <span className="block text-rose-300">{deleteError}</span>}
          </span>
        </div>
        {totalOnDisk > 0 && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              dictation.unload();
              setDeleteError(null);
              void window.commandDeck.deleteVoiceModels().then((res) => {
                if (!res.ok) setDeleteError(`Couldn't delete: ${res.error || 'unknown error'}`);
                refresh();
              });
            }}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white/[0.06] hover:bg-rose-500/20 border border-white/10 hover:border-rose-400/30 text-[12px] text-slate-200 hover:text-rose-100 shrink-0 transition-colors disabled:opacity-40"
            title={busy ? 'Finish the dictation first' : 'Delete downloaded speech models'}
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Delete</span>
          </button>
        )}
      </div>
    </div>
  );
};
