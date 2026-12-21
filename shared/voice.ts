/**
 * Voice dictation: which Whisper models the app may download, the dictation settings, and the
 * pure text helpers the composer uses. Speech is transcribed on this PC (WebGPU in a renderer
 * worker, see src/voice/); the only network use is the one-time model download, which the main
 * process does from Hugging Face at a pinned commit (electron/voiceModels.ts).
 */

export type VoiceModelKey = 'turbo' | 'base';

export interface VoiceModelSpec {
  key: VoiceModelKey;
  /** Hugging Face repo, owner/name. */
  repo: string;
  /** Pinned commit, so the files on disk never change under us. */
  revision: string;
  label: string;
  detail: string;
  /** Rough download size, for the UI. */
  approxMb: number;
  /** Per-file quantisation passed to transformers.js. */
  dtype: Record<string, string>;
}

export const VOICE_MODELS: Record<VoiceModelKey, VoiceModelSpec> = {
  turbo: {
    key: 'turbo',
    repo: 'onnx-community/whisper-large-v3-turbo',
    revision: '360ebcde2559d60bb474678be3c1de9ef347d01a',
    label: 'Whisper Large v3 Turbo',
    detail: 'Most accurate. About 0.5 s per clip on a modern GPU.',
    approxMb: 760,
    // Electron's WebGPU has no shader-f16 here, so the encoder is 4-bit rather than fp16
    dtype: { encoder_model: 'q4', decoder_model_merged: 'q4' },
  },
  base: {
    key: 'base',
    repo: 'onnx-community/whisper-base',
    revision: '27a07b4b52b3a4c5886134bb4320e93e1a4bbc7c',
    label: 'Whisper Base',
    detail: 'Smaller download and lighter on the GPU, but makes more mistakes.',
    approxMb: 210,
    dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' },
  },
};

export const DEFAULT_VOICE_MODEL: VoiceModelKey = 'turbo';

/** Whisper language codes offered in Settings (Whisper needs one; it doesn't auto-detect here). */
export const VOICE_LANGUAGES: { code: string; label: string }[] = [
  { code: 'en', label: 'English' },
  { code: 'es', label: 'Spanish' },
  { code: 'fr', label: 'French' },
  { code: 'de', label: 'German' },
  { code: 'it', label: 'Italian' },
  { code: 'pt', label: 'Portuguese' },
  { code: 'nl', label: 'Dutch' },
  { code: 'pl', label: 'Polish' },
  { code: 'sv', label: 'Swedish' },
  { code: 'tr', label: 'Turkish' },
  { code: 'ru', label: 'Russian' },
  { code: 'uk', label: 'Ukrainian' },
  { code: 'ar', label: 'Arabic' },
  { code: 'hi', label: 'Hindi' },
  { code: 'ja', label: 'Japanese' },
  { code: 'ko', label: 'Korean' },
  { code: 'zh', label: 'Chinese' },
];

export interface VoiceDictationSettings {
  /** Show the mic button and Ctrl+M (default on). */
  enabled?: boolean;
  model?: VoiceModelKey;
  /** Whisper language code (default 'en'). */
  language?: string;
  /** Send the prompt as soon as the transcription lands (default off). */
  autoSend?: boolean;
  /** Drop um / uh / erm / hmm ... from the text (default on). */
  removeFillers?: boolean;
  /** Names and terms Whisper should expect (comma separated), on top of DEFAULT_VOCABULARY. */
  vocabulary?: string;
}

export interface ResolvedVoiceSettings {
  enabled: boolean;
  model: VoiceModelKey;
  language: string;
  autoSend: boolean;
  removeFillers: boolean;
  vocabulary: string;
}

export function resolveVoiceSettings(raw: VoiceDictationSettings | undefined): ResolvedVoiceSettings {
  const model = raw?.model && Object.hasOwn(VOICE_MODELS, raw.model) ? raw.model : DEFAULT_VOICE_MODEL;
  const language =
    raw?.language && VOICE_LANGUAGES.some((l) => l.code === raw.language) ? raw.language : 'en';
  return {
    enabled: raw?.enabled !== false,
    model,
    language,
    autoSend: raw?.autoSend === true,
    removeFillers: raw?.removeFillers !== false,
    vocabulary: cleanVocabulary(raw?.vocabulary),
  };
}

/** Longest custom word list kept (it all goes into every Whisper prompt). */
export const MAX_VOCABULARY_CHARS = 400;

/**
 * The user's word list, tidied: no control characters or Whisper special-token markers ("<|"),
 * one space after each comma, capped at MAX_VOCABULARY_CHARS.
 */
export function cleanVocabulary(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .split(/[,;\r\n]+/)
    .map((w) => w.replace(/[\u0000-\u001f\u007f<>|]+/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(', ')
    .slice(0, MAX_VOCABULARY_CHARS)
    .replace(/,\s*$/, '');
}

/** Settings patch from the renderer: keep only known keys with valid values. */
export function sanitizeVoiceSettings(raw: unknown): VoiceDictationSettings | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const out: VoiceDictationSettings = {};
  if (typeof r.model === 'string' && Object.hasOwn(VOICE_MODELS, r.model)) out.model = r.model as VoiceModelKey;
  if (typeof r.language === 'string' && VOICE_LANGUAGES.some((l) => l.code === r.language)) {
    out.language = r.language;
  }
  if (typeof r.enabled === 'boolean') out.enabled = r.enabled;
  if (typeof r.autoSend === 'boolean') out.autoSend = r.autoSend;
  if (typeof r.removeFillers === 'boolean') out.removeFillers = r.removeFillers;
  if (typeof r.vocabulary === 'string') out.vocabulary = cleanVocabulary(r.vocabulary);
  return out;
}

/** Whisper's markers for non-speech ([BLANK_AUDIO], (music) ...). */
const NON_SPEECH_TAG = /[[(](?:blank[ _]audio|silence|music|noise|inaudible|no speech|applause|laughter)[^\])]*[\])]/gi;

/** Tidy a Whisper transcript: drop non-speech tags and squash whitespace. */
export function cleanTranscript(raw: string): string {
  const text = (raw || '').replace(NON_SPEECH_TAG, ' ').replace(/\s+/g, ' ').trim();
  return /[\p{L}\p{N}]/u.test(text) ? text : '';
}

/**
 * Seconds of the clip that are louder than background noise, from 30 ms frames of 16 kHz mono.
 * Whisper invents text ("Thank you.") for silence, so a clip with almost no voice is skipped.
 */
export function voicedSeconds(samples: Float32Array, sampleRate = 16000): number {
  const frame = Math.max(1, Math.round(sampleRate * 0.03));
  let voicedFrames = 0;
  for (let i = 0; i + frame <= samples.length; i += frame) {
    let sum = 0;
    for (let j = i; j < i + frame; j++) sum += samples[j] * samples[j];
    if (Math.sqrt(sum / frame) > 0.01) voicedFrames++;
  }
  return (voicedFrames * frame) / sampleRate;
}

/** um, umm, uh, uhm, erm, er, ah, hmm, mm (whole words only: "umbrella", "her", "ahead" stay). */
const FILLER_WORD = /^(?:u+m+|u+h+m*|e+r+m*|a+h+|h+m+|m{2,})$/i;
const WORD_PARTS = /^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}]*)$/u;

/**
 * Removes spoken fillers from a transcript and repairs what's around them: a filler that ended a
 * sentence hands its full stop to the word before it, and the word after a dropped
 * sentence-start filler gets its capital ("Um... yeah, so" -> "Yeah, so").
 */
export function removeFillers(text: string): string {
  const kept: { lead: string; core: string; trail: string }[] = [];
  let capitalizeNext = false;
  for (const token of text.split(/\s+/)) {
    if (!token) continue;
    const m = WORD_PARTS.exec(token);
    const lead = m?.[1] ?? '';
    const core = m?.[2] ?? token;
    const trail = m?.[3] ?? '';
    if (FILLER_WORD.test(core.replace(/-+$/, ''))) {
      const prev = kept[kept.length - 1];
      const endsSentence = /[.?!]/.test(trail.replace(/\.{2,}|…/g, ''));
      if (!prev || /[.?!]$/.test(prev.trail)) {
        capitalizeNext = true; // the filler started a sentence
      } else if (endsSentence) {
        prev.trail = `${prev.trail.replace(/[,;:\-–—]+$/, '')}.`;
        capitalizeNext = true;
      } else if (/,$/.test(prev.trail) && /^,/.test(trail)) {
        prev.trail = prev.trail.replace(/,$/, ''); // "we should, uh, add" -> "we should add"
      }
      continue;
    }
    let word = core;
    if (capitalizeNext && word) {
      word = word.charAt(0).toUpperCase() + word.slice(1);
      capitalizeNext = false;
    }
    kept.push({ lead, core: word, trail });
  }
  return kept.map((w) => `${w.lead}${w.core}${w.trail}`).join(' ');
}

/**
 * Everyday words that only have a capital because Whisper took a pause for a sentence break
 * ("I think... The thing is"). Names are never in here, so they keep their capitals.
 */
const COMMON_WORDS = new Set(
  (
    'a an the and but or nor so because if then than when while where what which who whom whose how why ' +
    'that this these those there here it its we you they he she me my our your their them us him her ' +
    'is are was were be been being am do does did done have has had can could would should will might may must ' +
    'not no yes yeah yep nope okay ok well just like also actually maybe really basically probably ' +
    'now then after before until with without for from to of in on at by about as into onto over under ' +
    'again still even only all any some every each more most much many other another one two three ' +
    'first next last let make get go going gonna want wanna need think know see look use add fix put set ' +
    'try change show run check keep take give sort kind bit thing things something anything everything ' +
    'nothing way though although otherwise instead since whether either too very quite pretty right sure ' +
    'don doesn didn won wouldn couldn shouldn isn aren wasn weren haven hasn hadn ain'
  ).split(' ')
);

/** Lowercases `token`'s word when it's a capitalised everyday word ("The" -> "the", "Claude" stays). */
function lowerIfCommon(token: string): string {
  const m = WORD_PARTS.exec(token);
  if (!m) return token;
  const [, lead, core, trail] = m;
  if (!/^\p{Lu}[^\p{Lu}]*$/u.test(core)) return token; // not Capitalised (or "I", "API")
  if (!COMMON_WORDS.has(core.toLowerCase().split(/['’]/)[0])) return token;
  return `${lead}${core.charAt(0).toLowerCase()}${core.slice(1)}${trail}`;
}

/** Word without its punctuation, lowercased (for spotting a repeat). */
function bareWord(token: string): string {
  return (WORD_PARTS.exec(token)?.[2] ?? token).toLowerCase();
}

const PAUSE_DOTS = /\s*(?:\.{2,}|…)(?:\s*(?:\.{2,}|…))*\s*/g;

/**
 * Whisper writes a pause as an ellipsis and often starts a "new sentence" after it. Dictation
 * should read as if there was no pause: "So... The thing is... the thing is we" -> "So the thing
 * is we". A word repeated across the pause (a restart) is kept once; an ellipsis at the very end
 * becomes a full stop.
 */
export function removePauseDots(text: string): string {
  if (!/\.{2}|…/.test(text)) return text;
  const tokens = text.replace(PAUSE_DOTS, ' … ').split(/\s+/).filter(Boolean);
  const out: string[] = [];
  let paused = false;
  for (const token of tokens) {
    if (token === '…') {
      paused = true;
      continue;
    }
    let word = token;
    if (paused && out.length) {
      const prevIndex = out.length - 1;
      if (/^[\p{P}]+$/u.test(word)) {
        // punctuation left over after the dots ("so... , then"): keep what the previous word had
        paused = false;
        continue;
      }
      if (bareWord(out[prevIndex]) === bareWord(word) && !/[.?!]$/.test(out[prevIndex])) {
        // a restart ("The... the thing"): keep one, with the first one's capital
        const first = out.pop() as string;
        const firstCap = /^[^\p{L}]*\p{Lu}/u.test(first);
        word = word.replace(/\p{L}/u, (c) => (firstCap ? c.toUpperCase() : c.toLowerCase()));
      }
      const before = out[out.length - 1];
      if (before !== undefined && !/[.?!]$/.test(before)) word = lowerIfCommon(word);
    }
    paused = false;
    out.push(word);
  }
  if (paused && out.length) {
    const last = out.length - 1;
    out[last] = /[.?!]$/.test(out[last]) ? out[last] : `${out[last].replace(/[,;:\-–—]+$/, '')}.`;
  }
  return out.join(' ');
}

/**
 * Joins two phrases that were transcribed separately (live dictation cuts at pauses). Whisper
 * ends each phrase with a full stop, so when the next one carries on in lowercase the stop
 * goes; when the first had no closing punctuation, an everyday word starting the next loses its
 * capital. A real sentence break (next phrase capitalised after a stop) is left alone.
 */
export function joinPhrases(a: string, b: string): string {
  if (!a || !b) return a || b;
  if (/^\p{Ll}/u.test(b)) return `${a.replace(/(?:\.{1,3}|…)$/, '')} ${b}`;
  if (!/[.?!…]$/.test(a)) {
    const [first, ...rest] = b.split(' ');
    return `${a} ${[lowerIfCommon(first), ...rest].join(' ')}`;
  }
  return `${a} ${b}`;
}

const loopWord = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');

/**
 * Whisper stuck in a loop: a run of n words said 3+ times back to back, at least 9 words in all
 * ("no, no, no" is fine). Returns where the first copy starts, its length and how many copies.
 */
function findLoop(words: string[]): { start: number; n: number; reps: number } | null {
  for (let n = 1; n <= 12; n++) {
    for (let i = 0; i + 3 * n <= words.length; i++) {
      let reps = 1;
      const same = (a: number, b: number) => {
        for (let k = 0; k < n; k++) if (words[a + k] !== words[b + k]) return false;
        return true;
      };
      while (i + (reps + 1) * n <= words.length && same(i, i + reps * n)) reps++;
      if (reps >= 3 && n * reps >= 9) return { start: i, n, reps };
    }
  }
  return null;
}

/** Keeps one copy of any looped run of words (and drops a cut-off copy after the last one). */
export function collapseRepeats(text: string): string {
  let tokens = text.split(/\s+/).filter(Boolean);
  for (let guard = 0; guard < 20; guard++) {
    const words = tokens.map(loopWord);
    const loop = findLoop(words);
    if (!loop) break;
    let end = loop.start + loop.n * loop.reps;
    let k = 0;
    while (end + k < words.length && k < loop.n && words[end + k] === words[loop.start + k]) k++;
    end += k;
    tokens = [...tokens.slice(0, loop.start + loop.n), ...tokens.slice(end)];
  }
  return tokens.join(' ');
}

/**
 * A pass that looks like Whisper made it up from the prompt rather than heard it: it loops, or it
 * opens with five words in a row straight out of the prompt (on near-silence Whisper will carry
 * on from the prompt instead of transcribing). Such a pass is redone without a prompt.
 */
export function looksMadeUp(text: string, prompt: string): boolean {
  const words = text.split(/\s+/).map(loopWord).filter(Boolean);
  if (findLoop(words)) return true;
  if (words.length < 5 || !prompt) return false;
  const head = words.slice(0, 5).join(' ');
  const p = prompt.split(/\s+/).map(loopWord).filter(Boolean);
  for (let i = 0; i + 5 <= p.length; i++) if (p.slice(i, i + 5).join(' ') === head) return true;
  return false;
}

/** Names Whisper should always expect in this app (it misspells product names otherwise). */
export const DEFAULT_VOCABULARY = 'Claude, Claude Code, Chud Code, Gemini, Qwen, GitHub, TypeScript, npm';

/** Most of the earlier dictation given to Whisper as context. */
const PROMPT_PREVIOUS_CHARS = 300;

/**
 * Text for Whisper's prompt (its "previous text" slot): the word list, then the end of what's
 * been dictated so far. Whisper spells the listed names the same way and carries the sentence on
 * from the earlier words, which helps most with accents and names. The earlier text loses its
 * final full stop so a phrase that continues the sentence isn't started as a new one.
 */
export function whisperPrompt(vocabulary: string, previous: string): string {
  const words = [DEFAULT_VOCABULARY, cleanVocabulary(vocabulary)].filter(Boolean).join(', ');
  let prev = previous.trim();
  if (prev.length > PROMPT_PREVIOUS_CHARS) {
    prev = prev.slice(-PROMPT_PREVIOUS_CHARS);
    prev = prev.slice(prev.indexOf(' ') + 1); // whole words only
  }
  prev = prev.replace(/[\u0000-\u001f<>|]+/g, ' ').replace(/(?:\.{1,3}|…)$/, '');
  return prev ? `${words}. ${prev}` : `${words}.`;
}

/**
 * Where to split a long recording: the middle of its quietest 100 ms frame (a pause between
 * words), as an index into `samples`. Live dictation freezes the text before that point so
 * Whisper never gets more than its 30 s window.
 */
export function quietestCut(samples: Float32Array, sampleRate = 16000): number {
  const frame = Math.max(1, Math.round(sampleRate * 0.1));
  if (samples.length <= frame) return samples.length;
  let best = 0;
  let bestEnergy = Infinity;
  for (let i = 0; i + frame <= samples.length; i += frame) {
    let sum = 0;
    for (let j = i; j < i + frame; j++) sum += samples[j] * samples[j];
    // ties go to the later frame, so more audio is frozen per cut
    if (sum <= bestEnergy) {
      bestEnergy = sum;
      best = i;
    }
  }
  return best + Math.floor(frame / 2);
}

/**
 * Put dictated text into the prompt at the caret (replacing any selection), adding a space on
 * either side only where words would otherwise run together. Returns the new text and caret.
 */
export function insertDictation(
  prompt: string,
  insert: string,
  selStart: number,
  selEnd: number = selStart
): { text: string; cursor: number } {
  const clean = insert.trim();
  const start = Math.max(0, Math.min(selStart, prompt.length));
  const end = Math.max(start, Math.min(selEnd, prompt.length));
  if (!clean) return { text: prompt, cursor: end };
  const before = prompt.slice(0, start);
  const after = prompt.slice(end);
  const lead = before && !/\s$/.test(before) ? ' ' : '';
  const trail = after && !/^[\s.,;:!?)\]}]/.test(after) ? ' ' : '';
  const text = `${before}${lead}${clean}${trail}${after}`;
  return { text, cursor: before.length + lead.length + clean.length + trail.length };
}

/** Recording length shown on the mic button: m:ss. */
export function formatDictationTime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
