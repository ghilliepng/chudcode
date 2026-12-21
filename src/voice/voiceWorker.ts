/// <reference lib="webworker" />
/**
 * Voice dictation worker: runs Whisper (transformers.js + onnxruntime-web) on the GPU through
 * WebGPU, or on the CPU (WASM) when there is no usable GPU. All files come from chudvoice://
 * (electron/voiceModels.ts); this worker never reaches the network itself.
 */
import { env, pipeline } from '@huggingface/transformers';
import {
  VOICE_MODELS,
  collapseRepeats,
  looksMadeUp,
  whisperPrompt,
  type VoiceModelKey,
} from '../../shared/voice';
import type { VoiceWorkerRequest, VoiceWorkerResponse } from './voiceProtocol';

const ctx = self as unknown as DedicatedWorkerGlobalScope;
const post = (msg: VoiceWorkerResponse) => ctx.postMessage(msg);

env.allowLocalModels = false;
env.useBrowserCache = false;
env.useWasmCache = false;
const onnxEnv = env.backends.onnx as { wasm?: { wasmPaths?: unknown; numThreads?: number } };
if (onnxEnv.wasm) {
  onnxEnv.wasm.wasmPaths = {
    mjs: 'chudvoice://ort/ort-wasm-simd-threaded.asyncify.mjs',
    wasm: 'chudvoice://ort/ort-wasm-simd-threaded.asyncify.wasm',
  };
}
// transformers.js asks huggingface.co for files; send those to the app's own model store instead
const realFetch = globalThis.fetch.bind(globalThis);
env.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const m = /^https:\/\/huggingface\.co\/(.+)$/.exec(url);
  if (!m) return Promise.reject(new Error(`Voice dictation blocked a request to ${url}`));
  return realFetch(`chudvoice://hf/${m[1]}`, init);
}) as typeof fetch;

interface WhisperTokenizer {
  encode: (text: string, opts: { add_special_tokens: boolean }) => number[];
  decode: (ids: number[], opts: { skip_special_tokens: boolean }) => string;
  convert_tokens_to_ids: (token: string) => number | null | undefined;
}

type Asr = ((audio: Float32Array, opts: Record<string, unknown>) => Promise<{ text: string } | { text: string }[]>) & {
  processor: (audio: Float32Array) => Promise<{ input_features: unknown }>;
  tokenizer: WhisperTokenizer;
  model: { generate: (opts: Record<string, unknown>) => Promise<{ tolist: () => (number | bigint)[][] }> };
};

const SAMPLE_RATE = 16000;
/** Whisper's decoder holds 448 tokens; the prompt may use up to half (as OpenAI's Whisper does). */
const MAX_DECODER_TOKENS = 448;
const MAX_PROMPT_TOKENS = 200;
/**
 * Most tokens a clip may produce: speech is about 4 tokens a second, so this only cuts off a
 * pass that's stuck repeating itself (which would otherwise run on for seconds).
 */
const maxNewTokens = (seconds: number) => Math.ceil(seconds * 12) + 16;

interface LoadedModel {
  key: VoiceModelKey;
  asr: Asr & { dispose?: () => Promise<void> };
  device: 'webgpu' | 'wasm';
}

let loaded: LoadedModel | null = null;
let loading: Promise<LoadedModel> | null = null;
let loadingKey: VoiceModelKey | null = null;

async function pickDevice(): Promise<'webgpu' | 'wasm'> {
  try {
    const gpu = (navigator as Navigator & { gpu?: { requestAdapter: (o?: unknown) => Promise<unknown> } }).gpu;
    const adapter = gpu ? await gpu.requestAdapter({ powerPreference: 'high-performance' }) : null;
    return adapter ? 'webgpu' : 'wasm';
  } catch {
    return 'wasm';
  }
}

async function load(key: VoiceModelKey): Promise<LoadedModel> {
  // One load at a time: a switch to another model waits for the current load to finish
  while (loading) {
    if (loadingKey === key) return loading;
    await loading.catch(() => {});
  }
  if (loaded?.key === key) return loaded;
  const run = async (): Promise<LoadedModel> => {
    if (loaded) {
      const old = loaded;
      loaded = null;
      await old.asr.dispose?.().catch(() => {});
    }
    const spec = VOICE_MODELS[key];
    const device = await pickDevice();
    const asr = (await pipeline('automatic-speech-recognition', spec.repo, {
      device,
      dtype: spec.dtype as never,
      // no `revision`: the app's model store always serves the commit pinned in shared/voice.ts
      progress_callback: (p: { status: string; progress?: number; loaded?: number; total?: number }) => {
        if (p.status === 'progress_total') {
          post({ type: 'progress', key, progress: p.progress ?? 0, loaded: p.loaded ?? 0, total: p.total ?? 0 });
        }
      },
    })) as unknown as Asr & { dispose?: () => Promise<void> };
    // A tiny first run (with a prompt, like real ones) compiles the GPU shaders, so the user's
    // first clip isn't the slow one
    await transcribe(asr, new Float32Array(SAMPLE_RATE), 'en', whisperPrompt('', ''));
    loaded = { key, asr, device };
    return loaded;
  };
  loadingKey = key;
  loading = run().finally(() => {
    loading = null;
    loadingKey = null;
  });
  return loading;
}

ctx.onmessage = async (e: MessageEvent<VoiceWorkerRequest>) => {
  const msg = e.data;
  if (msg.type === 'load') {
    try {
      const m = await load(msg.model);
      post({ type: 'ready', key: m.key, device: m.device });
    } catch (err) {
      post({ type: 'load-error', key: msg.model, error: describe(err) });
    }
    return;
  }
  if (msg.type === 'transcribe') {
    try {
      const m = await load(msg.model);
      const text = await transcribe(m.asr, msg.audio, msg.language, msg.prompt || '');
      post({ type: 'result', id: msg.id, text: text || '' });
    } catch (err) {
      post({ type: 'error', id: msg.id, error: describe(err) });
    }
  }
};

/**
 * One clip of up to 30 s. With a prompt, Whisper is primed the way OpenAI's `prompt` works:
 * <|startofprev|> prompt tokens, then the usual start tokens; only the new tokens are returned.
 * Longer clips (not sent by the controller) go through the pipeline's own 30 s chunking.
 */
async function transcribe(asr: Asr, audio: Float32Array, language: string, prompt: string): Promise<string> {
  const seconds = audio.length / SAMPLE_RATE;
  if (seconds > 30) {
    const out = await asr(audio, { language, task: 'transcribe', chunk_length_s: 30, stride_length_s: 5 });
    return Array.isArray(out) ? out.map((o) => o.text).join(' ') : out.text;
  }
  const tok = asr.tokenizer;
  const id = (token: string) => {
    const v = tok.convert_tokens_to_ids(token);
    if (typeof v !== 'number') throw new Error(`Speech model has no ${token} token`);
    return v;
  };
  const start = [id('<|startoftranscript|>'), id(`<|${language}|>`), id('<|transcribe|>'), id('<|notimestamps|>')];
  const { input_features } = await asr.processor(audio);
  const decode = async (withPrompt: string) => {
    const promptIds = withPrompt ? tok.encode(` ${withPrompt}`, { add_special_tokens: false }) : [];
    const init = promptIds.length
      ? [id('<|startofprev|>'), ...promptIds.slice(-MAX_PROMPT_TOKENS), ...start]
      : start;
    const out = await asr.model.generate({
      inputs: input_features,
      decoder_input_ids: init,
      max_new_tokens: Math.min(MAX_DECODER_TOKENS - init.length, maxNewTokens(seconds)),
    });
    const ids = out.tolist()[0].map(Number).slice(init.length);
    return tok.decode(ids, { skip_special_tokens: true });
  };
  const clean = prompt.trim();
  let text = await decode(clean);
  // made up from the prompt (Whisper does that on near-silence): hear it again without one
  if (clean && looksMadeUp(text, clean)) text = await decode('');
  return collapseRepeats(text);
}

function describe(err: unknown): string {
  const s = err instanceof Error ? err.message : String(err);
  return s.length > 300 ? `${s.slice(0, 300)}…` : s;
}
