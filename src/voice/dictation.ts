/**
 * Voice dictation controller (one per window): records the microphone, hands the audio to the
 * Whisper worker and gives the text back to whichever composer started the recording.
 *
 * Live text (onPartial): Whisper isn't a streaming model and each pass costs ~0.25 s plus ~25 ms
 * per token on WebGPU whatever the model size, so passes run back to back over only the phrase
 * being spoken. When a pass over 3 s or more of speech ends in a pause, its text is frozen and the
 * next phrase starts fresh; a phrase that runs past 8 s with no pause is frozen at its quietest
 * point. Every pass gets the words frozen so far (and the user's word list) as Whisper's prompt,
 * so phrases carry on from each other and names are spelt the same way.
 *
 * Stopping never re-reads the whole recording: the final text (onFinal) is the frozen phrases plus
 * the last live pass, or a pass over just the unfrozen tail when words came after that pass.
 *
 * The model loads while you speak (first use downloads it once), or a moment earlier when the
 * pointer moves onto the mic button. Loaded, it holds about 2 GB in this process and about 0.8 GB
 * on the GPU, so it stays only IDLE_UNLOAD_MS after the last use; then the worker is ended, which
 * frees that memory (and the GPU for games).
 */
import { useSyncExternalStore } from 'react';
import {
  VOICE_MODELS,
  cleanTranscript,
  joinPhrases,
  quietestCut,
  removeFillers,
  removePauseDots,
  voicedSeconds,
  whisperPrompt,
  type VoiceModelKey,
} from '../../shared/voice';
import type { VoiceWorkerRequest, VoiceWorkerResponse } from './voiceProtocol';

const IDLE_UNLOAD_MS = 2 * 60_000;
const MAX_RECORDING_MS = 5 * 60_000;
const MIN_VOICED_S = 0.25;
const SAMPLE_RATE = 16000;
/** Live text: how often to check for a free GPU, and the new audio a pass needs. */
const LIVE_TICK_MS = 50;
const LIVE_MIN_NEW_S = 0.25;
/**
 * A pass whose audio ends in PAUSE_S of quiet closes the phrase (its text is frozen) once the
 * phrase is MIN_PHRASE_S long, or after a LONG_PAUSE_S pause. Longer phrases give Whisper more
 * to go on, which matters for accents.
 */
const PAUSE_S = 0.35;
const MIN_PHRASE_S = 3;
const LONG_PAUSE_S = 1;
/** A phrase longer than this with no pause is frozen at its quietest point after FORCE_MIN_S. */
const FORCE_COMMIT_S = 8;
const FORCE_MIN_S = 4;
/** Silence before a phrase is skipped once it's longer than this (a little lead-in is kept). */
const SKIP_SILENCE_S = 1;
const LEAD_IN_S = 0.3;
/** The final pass freezes more first if the unfrozen tail is longer than this (Whisper reads 30 s). */
const FINAL_MAX_S = 25;
/** Voice after the last live pass that's just the click of stopping, not words. */
const TAIL_VOICED_S = 0.1;

export type DictationPhase = 'idle' | 'starting' | 'recording' | 'transcribing';

export interface DictationModelState {
  status: 'unloaded' | 'loading' | 'ready' | 'error';
  key: VoiceModelKey | null;
  /** 0-100 while loading. */
  progress: number;
  /** True when the files are being downloaded (first use), not just read from disk. */
  downloading: boolean;
  device?: 'webgpu' | 'wasm';
}

export interface DictationState {
  phase: DictationPhase;
  /** Composer that started the current recording. */
  owner: string | null;
  /** Composer that started the last recording (where errors and notices show). */
  lastOwner: string | null;
  startedAt: number;
  model: DictationModelState;
  /** Last problem to show the user (cleared by the next start or dismiss). */
  error: string | null;
  /** Short info line, e.g. nothing was heard. */
  notice: string | null;
}

export interface StartOptions {
  model: VoiceModelKey;
  language: string;
  /** Drop um / uh / erm ... from the text. */
  removeFillers: boolean;
  /** The user's word list for Whisper's prompt (comma separated). */
  vocabulary: string;
  /** Live text of the whole dictation so far, while recording (may change with every call). */
  onPartial: (text: string) => void;
  /** Final text when the recording ends ('' when no words were understood). */
  onFinal: (text: string) => void;
  /** The recording was thrown away (Esc, cancel button, or the mic couldn't open). */
  onCancel: () => void;
}

type Listener = () => void;

class DictationController {
  private state: DictationState = {
    phase: 'idle',
    owner: null,
    lastOwner: null,
    startedAt: 0,
    model: { status: 'unloaded', key: null, progress: 0, downloading: false },
    error: null,
    notice: null,
  };
  private listeners = new Set<Listener>();
  private levelListeners = new Set<Listener>();
  private level = 0;

  private worker: Worker | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (t: string) => void; reject: (e: Error) => void }>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  private stream: MediaStream | null = null;
  private captureCtx: AudioContext | null = null;
  private captureNode: ScriptProcessorNode | null = null;
  private maxTimer: ReturnType<typeof setTimeout> | null = null;
  private liveTimer: ReturnType<typeof setInterval> | null = null;
  /** The recording so far: 16 kHz mono blocks. */
  private pcm: Float32Array[] = [];
  private pcmLength = 0;
  /** Samples before `committed` are frozen as `committedText`. */
  private committed = 0;
  private committedText = '';
  /** Latest live text, for audio [liveFrom, liveTo). */
  private liveText = '';
  private liveFrom = -1;
  private liveTo = -1;
  /** Audio end of the last live pass started. */
  private lastPassEnd = 0;
  private liveBusy: Promise<void> | null = null;
  /** Bumped per recording, so a live pass from an earlier one is ignored. */
  private recToken = 0;
  private session: StartOptions | null = null;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  /** Bumped by every start/cancel, so a slow mic open from an older start is thrown away. */
  private startToken = 0;
  /** Bumped by every stop/cancel, so a transcription that was cancelled mid-way is discarded. */
  private stopToken = 0;
  /** Composers whose button is currently mounted (an owner not in here is orphaned). */
  private mounted = new Map<string, number>();

  getState = (): DictationState => this.state;
  getLevel = (): number => this.level;

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  subscribeLevel = (fn: Listener): (() => void) => {
    this.levelListeners.add(fn);
    return () => this.levelListeners.delete(fn);
  };

  private set(patch: Partial<DictationState>): void {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  private setModel(patch: Partial<DictationModelState>): void {
    this.set({ model: { ...this.state.model, ...patch } });
  }

  private setLevel(v: number): void {
    if (Math.abs(v - this.level) < 0.02) return;
    this.level = v;
    for (const fn of this.levelListeners) fn();
  }

  /** A composer's button mounted; the returned function is its unmount cleanup. */
  registerOwner(owner: string): () => void {
    this.mounted.set(owner, (this.mounted.get(owner) ?? 0) + 1);
    return () => {
      const n = (this.mounted.get(owner) ?? 1) - 1;
      if (n > 0) this.mounted.set(owner, n);
      else {
        this.mounted.delete(owner);
        // its composer is gone: nobody could stop this recording or use its text
        if (this.state.owner === owner) void this.cancel();
      }
    };
  }

  /** True when a recording or transcription is running whose composer is no longer on screen. */
  isOrphaned(): boolean {
    const { phase, owner } = this.state;
    return phase !== 'idle' && owner !== null && !this.mounted.has(owner);
  }

  dismiss(): void {
    if (this.state.error || this.state.notice) this.set({ error: null, notice: null });
  }

  private flashNotice(text: string): void {
    this.set({ notice: text });
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => this.set({ notice: null }), 4000);
  }

  // ---- worker / model ------------------------------------------------------------------------

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const w = new Worker(new URL('./voiceWorker.ts', import.meta.url), { type: 'module', name: 'voice-dictation' });
    w.onmessage = (e: MessageEvent<VoiceWorkerResponse>) => this.onWorkerMessage(e.data);
    w.onerror = (e) => {
      e.preventDefault?.();
      this.failWorker(`Voice dictation stopped working: ${e.message || 'worker error'}`);
    };
    this.worker = w;
    return w;
  }

  private onWorkerMessage(msg: VoiceWorkerResponse): void {
    switch (msg.type) {
      case 'progress':
        if (msg.key === this.state.model.key && this.state.model.status === 'loading') {
          this.setModel({ progress: Math.max(this.state.model.progress, Math.min(100, msg.progress)) });
        }
        break;
      case 'ready':
        if (msg.key === this.state.model.key) {
          this.setModel({ status: 'ready', progress: 100, downloading: false, device: msg.device });
        }
        this.armIdleUnload();
        break;
      case 'load-error':
        if (msg.key === this.state.model.key) {
          this.setModel({ status: 'error', downloading: false });
          this.set({ error: `Couldn't load the speech model: ${msg.error}` });
        }
        break;
      case 'result':
      case 'error': {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.type === 'result') p.resolve(msg.text);
        else p.reject(new Error(msg.error));
        break;
      }
    }
  }

  private failWorker(error: string): void {
    this.worker?.terminate();
    this.worker = null;
    for (const p of this.pending.values()) p.reject(new Error(error));
    this.pending.clear();
    this.setModel({ status: 'error', downloading: false });
    this.set({ error });
  }

  /** Starts loading a model (no-op when it's loaded or loading). */
  async preload(key: VoiceModelKey): Promise<void> {
    const m = this.state.model;
    if (m.key === key && (m.status === 'ready' || m.status === 'loading')) return;
    this.setModel({ status: 'loading', key, progress: 0, downloading: false, device: undefined });
    this.ensureWorker().postMessage({ type: 'load', model: key } satisfies VoiceWorkerRequest);
    try {
      const status = await window.commandDeck.getVoiceModelStatus();
      const bytes = status.find((s) => s.key === key)?.downloadedBytes ?? 0;
      if (this.state.model.key === key && this.state.model.status === 'loading') {
        this.setModel({ downloading: bytes < VOICE_MODELS[key].approxMb * 1e6 * 0.9 });
      }
    } catch {
      // status is cosmetic
    }
  }

  /** Ends the worker, which frees the model's GPU memory. */
  unload(): void {
    if (this.state.phase === 'recording' || this.state.phase === 'transcribing') return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.worker?.terminate();
    this.worker = null;
    for (const p of this.pending.values()) p.reject(new Error('Voice model unloaded'));
    this.pending.clear();
    this.setModel({ status: 'unloaded', key: null, progress: 0, downloading: false, device: undefined });
  }

  private armIdleUnload(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.state.phase === 'idle') this.unload();
      else this.armIdleUnload();
    }, IDLE_UNLOAD_MS);
  }

  /**
   * Whisper text for `audio`, which follows `previous` (the text frozen so far) in the recording.
   * Note: hands `audio`'s buffer over to the worker; `audio` is unusable afterwards.
   */
  private transcribe(audio: Float32Array, session: StartOptions, previous: string): Promise<string> {
    const worker = this.ensureWorker();
    const id = this.nextId++;
    return new Promise<string>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const req: VoiceWorkerRequest = {
        type: 'transcribe',
        id,
        model: session.model,
        language: session.language,
        audio,
        prompt: whisperPrompt(session.vocabulary, previous),
      };
      worker.postMessage(req, [audio.buffer]);
    });
  }

  // ---- recording -----------------------------------------------------------------------------

  async start(owner: string, opts: StartOptions): Promise<void> {
    if (this.state.phase !== 'idle') return;
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.set({ phase: 'starting', owner, lastOwner: owner, startedAt: Date.now(), error: null, notice: null });
    this.session = opts;
    const token = ++this.startToken;
    void this.preload(opts.model);
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (err) {
      if (token !== this.startToken) return;
      this.session = null;
      this.set({ phase: 'idle', owner: null, error: micErrorMessage(err) });
      opts.onCancel();
      return;
    }
    if (token !== this.startToken || (this.state.phase as DictationPhase) !== 'starting') {
      // cancelled while the permission prompt / device was opening
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    this.resetAudio();
    try {
      this.startCapture(stream);
    } catch (err) {
      stream.getTracks().forEach((t) => t.stop());
      this.session = null;
      this.set({ phase: 'idle', owner: null, error: `Couldn't record: ${describeError(err)}` });
      opts.onCancel();
      return;
    }
    this.maxTimer = setTimeout(() => void this.stop(), MAX_RECORDING_MS);
    this.liveTimer = setInterval(() => this.liveTick(), LIVE_TICK_MS);
    this.set({ phase: 'recording', startedAt: Date.now() });
  }

  /** Raw 16 kHz mono PCM straight from the mic (no encode/decode step), plus the level meter. */
  private startCapture(stream: MediaStream): void {
    const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
    try {
      this.wireCapture(ctx, stream);
    } catch (err) {
      void ctx.close().catch(() => {});
      throw err;
    }
  }

  private wireCapture(ctx: AudioContext, stream: MediaStream): void {
    void ctx.resume().catch(() => {});
    const source = ctx.createMediaStreamSource(stream);
    // ScriptProcessor rather than an AudioWorklet: a worklet needs a module URL, which the app's
    // CSP and file:// origin make awkward, and 64 ms blocks are cheap on the main thread
    const node = ctx.createScriptProcessor(1024, 1, 1);
    node.onaudioprocess = (e) => {
      if (this.state.phase !== 'recording') return;
      const block = e.inputBuffer.getChannelData(0);
      this.pcm.push(block.slice());
      this.pcmLength += block.length;
      let sum = 0;
      for (let i = 0; i < block.length; i++) sum += block[i] * block[i];
      this.setLevel(Math.min(1, Math.sqrt(sum / block.length) * 6));
    };
    source.connect(node);
    node.connect(ctx.destination); // a ScriptProcessor only runs while connected; it outputs silence
    // device unplugged / permission revoked: keep what was recorded and transcribe it
    for (const track of stream.getAudioTracks()) {
      track.onended = () => {
        if (this.stream === stream && this.state.phase === 'recording') void this.stop();
      };
    }
    this.stream = stream;
    this.captureCtx = ctx;
    this.captureNode = node;
  }

  private stopCapture(): void {
    if (this.maxTimer) clearTimeout(this.maxTimer);
    this.maxTimer = null;
    if (this.liveTimer) clearInterval(this.liveTimer);
    this.liveTimer = null;
    if (this.captureNode) this.captureNode.onaudioprocess = null;
    this.captureNode?.disconnect();
    this.captureNode = null;
    void this.captureCtx?.close().catch(() => {});
    this.captureCtx = null;
    this.stream?.getTracks().forEach((t) => {
      t.onended = null;
      t.stop();
    });
    this.stream = null;
    this.setLevel(0);
  }

  private resetAudio(): void {
    this.pcm = [];
    this.pcmLength = 0;
    this.committed = 0;
    this.committedText = '';
    this.liveText = '';
    this.liveFrom = -1;
    this.liveTo = -1;
    this.lastPassEnd = 0;
    this.recToken++;
  }

  /** Samples [from, to) of the recording as one array (a copy, safe to transfer to the worker). */
  private pcmSlice(from: number, to: number = this.pcmLength): Float32Array {
    const out = new Float32Array(Math.max(0, to - from));
    let pos = 0;
    let off = 0;
    for (const block of this.pcm) {
      const blockStart = pos;
      pos += block.length;
      if (pos <= from) continue;
      if (blockStart >= to) break;
      const s = Math.max(from, blockStart) - blockStart;
      const e = Math.min(to, pos) - blockStart;
      out.set(block.subarray(s, e), off);
      off += e - s;
    }
    return out;
  }

  /** Whisper text for this recording, tidied: no pause dots, and no fillers if that's on. */
  private tidy(raw: string, session: StartOptions): string {
    const text = removePauseDots(cleanTranscript(raw));
    return cleanTranscript(session.removeFillers ? removeFillers(text) : text);
  }

  /**
   * One live pass at a time, back to back, over the audio since the last frozen phrase. GPU only
   * (on the CPU a pass takes longer than the speech it covers).
   */
  private liveTick(): void {
    const session = this.session;
    if (!session || this.state.phase !== 'recording' || this.liveBusy) return;
    if (this.state.model.status !== 'ready' || this.state.model.device !== 'webgpu') return;
    const end = this.pcmLength;
    if (end - this.lastPassEnd < LIVE_MIN_NEW_S * SAMPLE_RATE) return;
    this.lastPassEnd = end;
    const rec = this.recToken;
    this.liveBusy = (async () => {
      if (end - this.committed > FORCE_COMMIT_S * SAMPLE_RATE) {
        await this.commitHead(session, FORCE_MIN_S, FORCE_COMMIT_S);
      }
      const from = this.committed;
      const audio = this.pcmSlice(from, end);
      if (voicedSeconds(audio, SAMPLE_RATE) < MIN_VOICED_S) {
        // nothing said since the last phrase: drop the silence so passes stay short
        if (audio.length > SKIP_SILENCE_S * SAMPLE_RATE) this.committed = end - Math.round(LEAD_IN_S * SAMPLE_RATE);
        return;
      }
      // (checked before transcribe(), which hands the buffer over to the worker)
      const pauseAtEnd =
        quietAtEnd(audio, PAUSE_S) && (audio.length >= MIN_PHRASE_S * SAMPLE_RATE || quietAtEnd(audio, LONG_PAUSE_S));
      const text = this.tidy(await this.transcribe(audio, session, this.committedText), session);
      if (rec !== this.recToken || this.committed !== from) return;
      if (pauseAtEnd) {
        // the phrase is finished: freeze it
        this.committedText = joinPhrases(this.committedText, text);
        this.committed = end;
        this.liveText = '';
        this.liveFrom = this.liveTo = -1;
      } else {
        this.liveText = text;
        this.liveFrom = from;
        this.liveTo = end;
      }
      const shown = joinPhrases(this.committedText, this.liveText);
      if (shown && this.state.phase === 'recording') session.onPartial(shown);
    })()
      .catch(() => {
        // a failed live pass is retried on the next tick; the final pass reports real errors
      })
      .finally(() => {
        this.liveBusy = null;
      });
  }

  /**
   * Freezes the start of a phrase that's run on with no pause: transcribes it up to its quietest
   * point between minS and maxS in, so live passes stay short.
   */
  private async commitHead(session: StartOptions, minS: number, maxS: number): Promise<void> {
    const lo = this.committed + minS * SAMPLE_RATE;
    const hi = Math.min(this.pcmLength, this.committed + maxS * SAMPLE_RATE);
    const cut = lo >= hi ? hi : lo + quietestCut(this.pcmSlice(lo, hi), SAMPLE_RATE);
    const head = this.pcmSlice(this.committed, cut);
    const text =
      voicedSeconds(head, SAMPLE_RATE) >= MIN_VOICED_S
        ? this.tidy(await this.transcribe(head, session, this.committedText), session)
        : '';
    this.committedText = joinPhrases(this.committedText, text);
    this.committed = cut;
    this.liveText = '';
    this.liveFrom = this.liveTo = -1;
  }

  /**
   * The final text without re-reading the recording: the frozen phrases, plus the last live pass
   * when nothing was said after the audio it covered, or else a pass over just the unfrozen tail
   * (normally a few seconds, so a fraction of a second).
   */
  private async finishText(session: StartOptions): Promise<string> {
    const liveCoversEnd =
      this.liveFrom === this.committed &&
      voicedSeconds(this.pcmSlice(this.liveTo), SAMPLE_RATE) <= TAIL_VOICED_S;
    if (liveCoversEnd) return joinPhrases(this.committedText, this.liveText);
    // (only when live passes couldn't keep up, e.g. the model was still loading, or the CPU)
    while (this.pcmLength - this.committed > FINAL_MAX_S * SAMPLE_RATE) {
      await this.commitHead(session, FINAL_MAX_S - 10, FINAL_MAX_S);
    }
    const tail = this.pcmSlice(this.committed);
    if (voicedSeconds(tail, SAMPLE_RATE) < MIN_VOICED_S) return this.committedText;
    const text = this.tidy(await this.transcribe(tail, session, this.committedText), session);
    return joinPhrases(this.committedText, text);
  }

  /** Throws the recording away. */
  async cancel(): Promise<void> {
    if (this.state.phase === 'idle') return;
    const session = this.session;
    this.session = null;
    this.startToken++;
    this.stopToken++; // also discards a transcription in flight: its late result is not applied
    this.set({ phase: 'idle', owner: null });
    this.stopCapture();
    this.resetAudio();
    if (this.worker) this.armIdleUnload();
    session?.onCancel();
  }

  /** Stops recording and finishes the text (see finishText); the result goes to onFinal. */
  async stop(): Promise<void> {
    if (this.state.phase === 'starting') {
      await this.cancel();
      return;
    }
    if (this.state.phase !== 'recording') return;
    const session = this.session;
    const myStop = ++this.stopToken;
    const stale = () => myStop !== this.stopToken;
    this.set({ phase: 'transcribing' });
    this.stopCapture();
    let text = '';
    try {
      await this.liveBusy; // let a live pass finish so the frozen part stays consistent
      if (stale()) return;
      if (!session) return;
      if (voicedSeconds(this.pcmSlice(0), SAMPLE_RATE) < MIN_VOICED_S) {
        this.flashNotice("Didn't hear anything (check the mic in Windows sound settings)");
        return;
      }
      text = await this.finishText(session);
      if (stale()) return;
      if (!text) this.flashNotice("Didn't catch any words");
    } catch (err) {
      if (stale()) return;
      this.set({ error: `Transcription failed: ${describeError(err)}` });
      text = joinPhrases(this.committedText, this.liveText); // keep what was already shown
    } finally {
      // cancelled mid-transcription: cancel() already reset everything and told the composer
      if (!stale()) {
        this.session = null;
        this.resetAudio();
        this.set({ phase: 'idle', owner: null });
        if (this.worker) this.armIdleUnload();
        session?.onFinal(text);
      }
    }
  }
}

/** The last `seconds` of `audio` are all quiet (and `audio` is at least that long). */
function quietAtEnd(audio: Float32Array, seconds: number): boolean {
  const n = Math.round(seconds * SAMPLE_RATE);
  return audio.length >= n && voicedSeconds(audio.subarray(audio.length - n), SAMPLE_RATE) === 0;
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function micErrorMessage(err: unknown): string {
  const name = (err as { name?: string })?.name || '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Microphone access is blocked. In Windows Settings › Privacy & security › Microphone, turn on "Let desktop apps access your microphone".';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return 'No microphone found. Plug one in or pick a default input in Windows sound settings.';
  }
  if (name === 'NotReadableError' || name === 'AbortError') {
    return 'The microphone is busy or unavailable (another app may be holding it).';
  }
  return `Couldn't open the microphone: ${err instanceof Error ? err.message : String(err)}`;
}

export const dictation = new DictationController();

export function useDictationState(): DictationState {
  return useSyncExternalStore(dictation.subscribe, dictation.getState);
}

export function useDictationLevel(): number {
  return useSyncExternalStore(dictation.subscribeLevel, dictation.getLevel);
}

/** True while `owner`'s composer is recording or finishing a dictation (re-renders only on change). */
export function useDictationActive(owner: string): boolean {
  return useSyncExternalStore(dictation.subscribe, () => {
    const st = dictation.getState();
    return st.owner === owner && st.phase !== 'idle';
  });
}
