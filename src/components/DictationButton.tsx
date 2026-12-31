import React, { useEffect, useState } from 'react';
import { Loader2, Mic, Square, X } from 'lucide-react';
import { VOICE_MODELS, formatDictationTime, type ResolvedVoiceSettings } from '../../shared/voice';
import { dictation, useDictationLevel, useDictationState } from '../voice/dictation';
import { useStableHandler } from '../utils/reactHooks';

/** Holding the shortcut at least this long makes it push-to-talk (release stops). */
const HOLD_MS = 450;

/** Where the dictated text goes: the composer's prompt box. */
export interface DictationTarget {
  /** Recording is about to start: remember the caret / selection the text will replace. */
  begin: () => void;
  /** Live text so far (replaces the previous live text). */
  partial: (text: string) => void;
  /** Final text ('' = nothing understood: put the prompt back as it was). */
  final: (text: string) => void;
  /** Recording thrown away: put the prompt back as it was. */
  cancel: () => void;
}

interface Props {
  /** Stable id of the composer this button belongs to. */
  owner: string;
  /** This composer's pane has focus, so the keyboard shortcut is its. */
  active: boolean;
  voice: ResolvedVoiceSettings;
  target: DictationTarget;
}

/**
 * Mic button for the composer. Click (or Ctrl+M) to start, click again to stop; hold Ctrl+M to
 * talk and let go to stop. Esc cancels. The text appears at the caret as you speak.
 */
export function DictationButton({ owner, active, voice, target }: Props) {
  const state = useDictationState();
  const mine = state.owner === owner;
  const busyElsewhere = state.phase !== 'idle' && !mine;
  const orphaned = busyElsewhere && dictation.isOrphaned();

  // Closing this composer (split pane closed, voice turned off) must not leave its mic recording
  useEffect(() => dictation.registerOwner(owner), [owner]);

  const start = useStableHandler(() => {
    if (dictation.getState().phase !== 'idle') return;
    target.begin();
    void dictation.start(owner, {
      model: voice.model,
      language: voice.language,
      removeFillers: voice.removeFillers,
      vocabulary: voice.vocabulary,
      onPartial: (text) => target.partial(text),
      onFinal: (text) => target.final(text),
      onCancel: () => target.cancel(),
    });
  });

  // Ctrl+M: tap to start/stop, hold for push-to-talk. Esc cancels a recording.
  useEffect(() => {
    if (!active) return;
    let pressAt = 0;
    let startedByPress = false;
    const onDown = (e: KeyboardEvent) => {
      const st = dictation.getState();
      if (
        e.key === 'Escape' &&
        st.owner === owner &&
        st.phase !== 'idle' &&
        !document.querySelector('[data-media-preview-dialog="true"], [data-image-lightbox="true"]')
      ) {
        e.preventDefault();
        e.stopPropagation();
        startedByPress = false;
        void dictation.cancel();
        return;
      }
      if (e.key.toLowerCase() !== 'm' || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
      e.preventDefault();
      if (e.repeat) return;
      if (st.phase === 'idle') {
        pressAt = Date.now();
        startedByPress = true;
        start();
      } else if (st.owner === owner && (st.phase === 'recording' || st.phase === 'starting')) {
        startedByPress = false;
        void dictation.stop();
      }
    };
    const release = () => {
      if (!startedByPress) return;
      startedByPress = false;
      if (Date.now() - pressAt >= HOLD_MS) void dictation.stop();
    };
    const onUp = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === 'm' || e.key === 'Control' || e.key === 'Meta') release();
    };
    window.addEventListener('keydown', onDown, true);
    window.addEventListener('keyup', onUp, true);
    window.addEventListener('blur', release);
    return () => {
      window.removeEventListener('keydown', onDown, true);
      window.removeEventListener('keyup', onUp, true);
      window.removeEventListener('blur', release);
    };
  }, [active, owner, start]);

  const message = state.lastOwner === owner && state.phase === 'idle' ? state.error || state.notice : null;
  const isError = Boolean(state.error) && message === state.error;
  useEffect(() => {
    if (!isError) return;
    const t = setTimeout(() => dictation.dismiss(), 12_000);
    return () => clearTimeout(t);
  }, [isError, message]);

  const spec = VOICE_MODELS[voice.model];

  return (
    <div className="relative flex items-center">
      {message && (
        <div
          role={isError ? 'alert' : 'status'}
          style={{ backgroundColor: 'color-mix(in srgb, var(--sidebar-bg) 97%, #000)' }}
          className={`absolute left-0 bottom-full mb-2 w-[300px] max-w-[calc(100vw-2rem)] rounded-xl border shadow-2xl backdrop-blur-xl px-3 py-2 text-[12px] leading-snug z-50 flex items-start gap-2 ${
            isError ? 'border-rose-400/40 text-rose-100' : 'border-white/[0.14] text-slate-200'
          }`}
        >
          <span className="flex-1">{message}</span>
          <button
            type="button"
            onClick={() => dictation.dismiss()}
            className="p-0.5 rounded hover:bg-white/10 text-slate-400 hover:text-white shrink-0"
            title="Dismiss"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      )}

      {mine && (state.phase === 'recording' || state.phase === 'starting') ? (
        <RecordingPill startedAt={state.startedAt} starting={state.phase === 'starting'} />
      ) : orphaned ? (
        <button
          type="button"
          onClick={() => void dictation.cancel()}
          className="flex items-center gap-1.5 px-2 py-1 rounded-lg bg-rose-500/15 border border-rose-400/35 text-[12px] text-rose-100 hover:bg-rose-500/25 whitespace-nowrap"
          title="A dictation from a closed prompt box is still running. Click to cancel it."
        >
          <X className="w-3 h-3" />
          <span>Cancel dictation</span>
        </button>
      ) : mine && state.phase === 'transcribing' ? (
        <div
          className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white/[0.07] text-[12.5px] text-slate-200 whitespace-nowrap"
          title="Transcribing on this PC"
        >
          <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-300" />
          <span>
            {state.model.status === 'loading'
              ? `${state.model.downloading ? 'Downloading' : 'Loading'} speech model ${Math.round(state.model.progress)}%`
              : 'Transcribing…'}
          </span>
          <button
            type="button"
            onClick={() => void dictation.cancel()}
            className="p-0.5 rounded hover:bg-white/10 text-slate-400 hover:text-white"
            title="Cancel (discard this dictation)"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      ) : (
        <button
          type="button"
          disabled={busyElsewhere}
          onClick={start}
          onPointerEnter={() => void dictation.preload(voice.model)}
          className="flex items-center p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/[0.08] transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          title={`Dictate (Ctrl+M): tap to start and stop, or hold to talk. Esc cancels.\n${spec.label} runs on this PC${
            state.model.status === 'ready' ? '' : `; the first use downloads it once (about ${spec.approxMb} MB)`
          }.`}
          aria-label="Dictate with your voice"
        >
          <Mic className="w-[17px] h-[17px]" />
        </button>
      )}
    </div>
  );
}

function RecordingPill({ startedAt, starting }: { startedAt: number; starting: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, []);
  const state = useDictationState();
  const loadingNote =
    state.model.status !== 'loading'
      ? ''
      : state.model.downloading
        ? ` · downloading model ${Math.round(state.model.progress)}%`
        : ' · loading model';
  return (
    <div className="flex items-center gap-0.5 rounded-lg bg-rose-500/15 border border-rose-400/35 text-rose-100">
      <button
        type="button"
        onClick={() => void dictation.stop()}
        className="flex items-center gap-2 pl-2 pr-1.5 py-1 rounded-l-lg hover:bg-rose-500/20 transition-colors text-[12.5px] font-mono whitespace-nowrap"
        title="Stop and transcribe (Ctrl+M)"
      >
        <span className={`w-2 h-2 rounded-full bg-rose-400 ${starting ? 'opacity-40' : 'animate-pulse'}`} />
        <span>{starting ? 'Mic…' : formatDictationTime(now - startedAt)}</span>
        <LevelBars />
        {loadingNote && <span className="font-sans text-[11px] text-rose-200/80">{loadingNote}</span>}
        <Square className="w-3 h-3 fill-current" />
      </button>
      <button
        type="button"
        onClick={() => void dictation.cancel()}
        className="p-1.5 rounded-r-lg hover:bg-rose-500/20 text-rose-200/80 hover:text-white transition-colors"
        title="Cancel (Esc)"
      >
        <X className="w-3 h-3" />
      </button>
    </div>
  );
}

const BAR_WEIGHTS = [0.55, 1, 0.75, 0.4];

function LevelBars() {
  const level = useDictationLevel();
  return (
    <span className="flex items-center gap-[2px] h-3.5" aria-hidden>
      {BAR_WEIGHTS.map((w, i) => (
        <span
          key={i}
          className="w-[3px] rounded-full bg-rose-300 transition-[height] duration-75"
          style={{ height: `${Math.max(3, Math.round(14 * Math.min(1, level * w * 1.4)))}px` }}
        />
      ))}
    </span>
  );
}
