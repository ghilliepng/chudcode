/** Messages between the dictation controller (dictation.ts) and its Whisper worker. */
import type { VoiceModelKey } from '../../shared/voice';

export type VoiceWorkerRequest =
  | { type: 'load'; model: VoiceModelKey }
  | {
      type: 'transcribe';
      id: number;
      model: VoiceModelKey;
      language: string;
      audio: Float32Array;
      /** Whisper prompt: word list and the words before this clip (see whisperPrompt). */
      prompt?: string;
    };

export type VoiceWorkerResponse =
  | { type: 'progress'; key: VoiceModelKey; progress: number; loaded: number; total: number }
  | { type: 'ready'; key: VoiceModelKey; device: 'webgpu' | 'wasm' }
  | { type: 'load-error'; key: VoiceModelKey; error: string }
  | { type: 'result'; id: number; text: string }
  | { type: 'error'; id: number; error: string };
