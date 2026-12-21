// Voice dictation: the chudvoice:// model store (URL allowlist, disk cache, streaming download)
// and the text / settings helpers the composer uses.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ORT_FILES,
  createVoiceRequestHandler,
  deleteVoiceModels,
  getVoiceModelStatus,
  parseVoiceUrl,
  voiceModelDir,
} from '../../electron/voiceModels';
import { appPermissionAllowed } from '../../electron/mainSecurity';
import {
  DEFAULT_VOCABULARY,
  VOICE_MODELS,
  cleanTranscript,
  cleanVocabulary,
  collapseRepeats,
  formatDictationTime,
  insertDictation,
  joinPhrases,
  looksMadeUp,
  quietestCut,
  removeFillers,
  removePauseDots,
  resolveVoiceSettings,
  sanitizeVoiceSettings,
  voicedSeconds,
  whisperPrompt,
} from '../../shared/voice';
import { tempDir } from '../helpers/tmp';

const turbo = VOICE_MODELS.turbo;
const base = `chudvoice://hf/${turbo.repo}/resolve/main`;

describe('parseVoiceUrl', () => {
  test('accepts the ORT runtime files and allowlisted model files', () => {
    assert.deepEqual(parseVoiceUrl(`chudvoice://ort/${ORT_FILES[1]}`), { kind: 'ort', file: ORT_FILES[1] });
    const m = parseVoiceUrl(`${base}/onnx/encoder_model_q4.onnx`);
    assert.equal(m?.kind, 'model');
    assert.equal(m?.kind === 'model' && m.file, 'onnx/encoder_model_q4.onnx');
    assert.equal(m?.kind === 'model' && m.spec.key, 'turbo');
    // the pinned commit is accepted too
    assert.ok(parseVoiceUrl(`chudvoice://hf/${turbo.repo}/resolve/${turbo.revision}/config.json`));
  });

  test('rejects other repos, revisions, hosts, file types and path tricks', () => {
    const bad = [
      'chudvoice://hf/someone/whisper-evil/resolve/main/config.json',
      `chudvoice://hf/${turbo.repo}/resolve/deadbeef/config.json`,
      `chudvoice://hf/${turbo.repo}/blob/main/config.json`,
      `chudvoice://ort/ort.webgpu.min.mjs`,
      `chudvoice://ort/../package.json`,
      `chudvoice://evil/${turbo.repo}/resolve/main/config.json`,
      `${base}/model.exe`,
      `${base}/onnx/%2e%2e/%2e%2e/x.json`,
      `${base}/onnx%5C..%5Cx.json`,
      `${base}/.hidden.json`,
      `${base}/config.json?x=1`,
      `https://huggingface.co/${turbo.repo}/resolve/main/config.json`,
      'not a url',
    ];
    for (const u of bad) assert.equal(parseVoiceUrl(u), null, u);
  });
});

/** A fake huggingface.co: serves `files`, honours `Range: bytes=0-0`, counts full downloads. */
function fakeUpstream(files: Record<string, Uint8Array>, opts: { lieAboutLength?: boolean } = {}) {
  const calls: string[] = [];
  const fetchUpstream = async (url: string, init?: { headers?: Record<string, string> }) => {
    const m = /^https:\/\/huggingface\.co\/[^/]+\/[^/]+\/resolve\/([^/]+)\/(.+)$/.exec(url);
    assert.ok(m, url);
    assert.equal(m[1], turbo.revision, 'always downloads the pinned commit');
    const body = files[m[2]];
    if (!body) return new Response('Entry not found', { status: 404 });
    if (init?.headers?.range === 'bytes=0-0') {
      calls.push(`probe ${m[2]}`);
      return new Response(body.slice(0, 1), {
        status: 206,
        headers: { 'content-range': `bytes 0-0/${body.length}`, 'content-length': '1' },
      });
    }
    calls.push(`get ${m[2]}`);
    const len = opts.lieAboutLength ? body.length + 10 : body.length;
    return new Response(body, { status: 200, headers: { 'content-length': String(len) } });
  };
  return { calls, fetchUpstream };
}

const bytes = (n: number, seed = 7) => Uint8Array.from({ length: n }, (_, i) => (i * seed) & 0xff);

describe('voice request handler', () => {
  test('first request streams the download to the caller and caches it; later ones come from disk', async () => {
    const modelsDir = tempDir('voice-models');
    const enc = bytes(300_000);
    const up = fakeUpstream({ 'onnx/encoder_model_q4.onnx': enc });
    const handle = createVoiceRequestHandler({ modelsDir, ortDirs: [], fetchUpstream: up.fetchUpstream });

    const first = await handle(new Request(`${base}/onnx/encoder_model_q4.onnx`));
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('content-length'), String(enc.length));
    assert.deepEqual(new Uint8Array(await first.arrayBuffer()), enc);

    const onDisk = path.join(voiceModelDir(modelsDir, turbo), 'onnx', 'encoder_model_q4.onnx');
    for (let i = 0; i < 50 && !fs.existsSync(onDisk); i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(new Uint8Array(fs.readFileSync(onDisk)), enc);
    assert.equal(fs.existsSync(`${onDisk}.part`), false);

    const second = await handle(new Request(`${base}/onnx/encoder_model_q4.onnx`));
    assert.deepEqual(new Uint8Array(await second.arrayBuffer()), enc);
    assert.deepEqual(up.calls, ['get onnx/encoder_model_q4.onnx'], 'downloaded once');

    const probe = await handle(new Request(`${base}/onnx/encoder_model_q4.onnx`, { headers: { range: 'bytes=0-0' } }));
    assert.equal(probe.status, 206);
    assert.equal(probe.headers.get('content-range'), `bytes 0-0/${enc.length}`);

    const status = getVoiceModelStatus(modelsDir);
    assert.equal(status.find((s) => s.key === 'turbo')?.downloadedBytes, enc.length);
    assert.equal(status.find((s) => s.key === 'base')?.downloadedBytes, 0);
    assert.deepEqual(deleteVoiceModels(modelsDir), { ok: true });
    assert.equal(fs.existsSync(modelsDir), false);
  });

  test('a size probe for a file not yet downloaded asks upstream for one byte only', async () => {
    const modelsDir = tempDir('voice-probe');
    const up = fakeUpstream({ 'tokenizer.json': bytes(5000) });
    const handle = createVoiceRequestHandler({ modelsDir, ortDirs: [], fetchUpstream: up.fetchUpstream });
    const res = await handle(new Request(`${base}/tokenizer.json`, { headers: { range: 'bytes=0-0' } }));
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-range'), 'bytes 0-0/5000');
    assert.deepEqual(up.calls, ['probe tokenizer.json']);
    assert.equal(getVoiceModelStatus(modelsDir).find((s) => s.key === 'turbo')?.downloadedBytes, 0);
  });

  test('missing upstream files pass through as 404 (transformers.js treats some as optional)', async () => {
    const modelsDir = tempDir('voice-404');
    const up = fakeUpstream({});
    const handle = createVoiceRequestHandler({ modelsDir, ortDirs: [], fetchUpstream: up.fetchUpstream });
    assert.equal((await handle(new Request(`${base}/generation_config.json`))).status, 404);
    assert.equal((await handle(new Request(`${base}/config.json`, { headers: { range: 'bytes=0-0' } }))).status, 404);
  });

  test('a truncated download is not cached', async () => {
    const modelsDir = tempDir('voice-short');
    const up = fakeUpstream({ 'config.json': bytes(1000) }, { lieAboutLength: true });
    const handle = createVoiceRequestHandler({ modelsDir, ortDirs: [], fetchUpstream: up.fetchUpstream });
    const res = await handle(new Request(`${base}/config.json`));
    await res.arrayBuffer().catch(() => {});
    await new Promise((r) => setTimeout(r, 100));
    const dir = voiceModelDir(modelsDir, turbo);
    assert.equal(fs.existsSync(path.join(dir, 'config.json')), false);
    assert.equal(fs.existsSync(path.join(dir, 'config.json.part')), false);
  });

  test('refuses non-GET and unknown URLs without touching the network', async () => {
    const modelsDir = tempDir('voice-deny');
    const up = fakeUpstream({ 'config.json': bytes(10) });
    const handle = createVoiceRequestHandler({ modelsDir, ortDirs: [], fetchUpstream: up.fetchUpstream });
    assert.equal((await handle(new Request(`${base}/config.json`, { method: 'POST', body: 'x' }))).status, 405);
    assert.equal((await handle(new Request('chudvoice://hf/evil/repo/resolve/main/config.json'))).status, 404);
    assert.deepEqual(up.calls, []);
  });

  test('serves the ORT runtime from the first folder that has it, as JS / WASM', async () => {
    const empty = tempDir('voice-ort-empty');
    const ortDir = tempDir('voice-ort');
    fs.writeFileSync(path.join(ortDir, ORT_FILES[0]), 'export default 1;');
    fs.writeFileSync(path.join(ortDir, ORT_FILES[1]), Buffer.from([0, 97, 115, 109]));
    const handle = createVoiceRequestHandler({
      modelsDir: tempDir('voice-ort-models'),
      ortDirs: [empty, ortDir],
      fetchUpstream: async () => assert.fail('no network for ORT files'),
    });
    const mjs = await handle(new Request(`chudvoice://ort/${ORT_FILES[0]}`));
    assert.equal(mjs.headers.get('content-type'), 'text/javascript');
    assert.equal(await mjs.text(), 'export default 1;');
    const wasm = await handle(new Request(`chudvoice://ort/${ORT_FILES[1]}`));
    assert.equal(wasm.headers.get('content-type'), 'application/wasm');
  });
});

describe('mic permission', () => {
  test('audio-only media for the app page; never camera, screen or other pages', () => {
    assert.equal(appPermissionAllowed('media', ['audio'], true), true);
    assert.equal(appPermissionAllowed('media', ['audio', 'video'], true), false);
    assert.equal(appPermissionAllowed('media', ['video'], true), false);
    assert.equal(appPermissionAllowed('media', [], true), false);
    assert.equal(appPermissionAllowed('media', undefined, true), false);
    assert.equal(appPermissionAllowed('media', ['audio'], false), false);
    assert.equal(appPermissionAllowed('clipboard-read', undefined, false), true);
    assert.equal(appPermissionAllowed('geolocation', undefined, true), false);
    assert.equal(appPermissionAllowed('display-capture', undefined, true), false);
  });
});

describe('dictation text helpers', () => {
  test('insertDictation spaces words apart only where needed and replaces a selection', () => {
    assert.deepEqual(insertDictation('', ' hello world. ', 0), { text: 'hello world.', cursor: 12 });
    assert.deepEqual(insertDictation('fix', 'the bug', 3), { text: 'fix the bug', cursor: 11 });
    assert.deepEqual(insertDictation('fix ', 'the bug', 4), { text: 'fix the bug', cursor: 11 });
    assert.deepEqual(insertDictation('ab', 'X', 1), { text: 'a X b', cursor: 4 });
    assert.deepEqual(insertDictation('see .', 'file', 4), { text: 'see file.', cursor: 8 });
    assert.deepEqual(insertDictation('replace THIS now', 'that', 8, 12), { text: 'replace that now', cursor: 12 });
    assert.deepEqual(insertDictation('keep', '   ', 2), { text: 'keep', cursor: 2 });
    assert.deepEqual(insertDictation('x', 'y', 99), { text: 'x y', cursor: 3 });
  });

  test('cleanTranscript drops non-speech tags and empty results', () => {
    assert.equal(cleanTranscript(' Please add a test. '), 'Please add a test.');
    assert.equal(cleanTranscript('[BLANK_AUDIO]'), '');
    assert.equal(cleanTranscript(' (music)  Hello  [NOISE] there '), 'Hello there');
    assert.equal(cleanTranscript(' ... '), '');
  });

  test('voicedSeconds counts loud frames, not silence or hiss', () => {
    const sr = 16000;
    const silence = new Float32Array(sr * 2);
    assert.equal(voicedSeconds(silence, sr), 0);
    const hiss = Float32Array.from({ length: sr * 2 }, () => (Math.random() - 0.5) * 0.004);
    assert.equal(voicedSeconds(hiss, sr), 0);
    const speechish = new Float32Array(sr * 2);
    for (let i = 0; i < sr; i++) speechish[i] = 0.2 * Math.sin((2 * Math.PI * 220 * i) / sr);
    const v = voicedSeconds(speechish, sr);
    assert.ok(v > 0.9 && v <= 1.05, String(v));
  });

  test('formatDictationTime', () => {
    assert.equal(formatDictationTime(0), '0:00');
    assert.equal(formatDictationTime(7_900), '0:07');
    assert.equal(formatDictationTime(125_000), '2:05');
  });
});

describe('voice settings', () => {
  test('defaults: on, Turbo, English, no auto-send', () => {
    assert.deepEqual(resolveVoiceSettings(undefined), {
      enabled: true,
      model: 'turbo',
      language: 'en',
      autoSend: false,
      removeFillers: true,
      vocabulary: '',
    });
    assert.deepEqual(
      resolveVoiceSettings({ enabled: false, model: 'base', language: 'de', autoSend: true, removeFillers: false }),
      { enabled: false, model: 'base', language: 'de', autoSend: true, removeFillers: false, vocabulary: '' }
    );
    assert.equal(resolveVoiceSettings({ model: 'huge' as never, language: 'xx' }).model, 'turbo');
  });

  test('inherited Object.prototype names are not model keys', () => {
    for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      assert.equal(resolveVoiceSettings({ model: name as never }).model, 'turbo', name);
      assert.deepEqual(sanitizeVoiceSettings({ model: name }), {}, name);
    }
  });

  test('sanitize keeps only known keys with valid values', () => {
    assert.equal(sanitizeVoiceSettings(null), undefined);
    assert.equal(sanitizeVoiceSettings([1]), undefined);
    assert.deepEqual(
      sanitizeVoiceSettings({ model: 'base', language: 'fr', autoSend: true, enabled: false, removeFillers: false, evil: 1 }),
      { model: 'base', language: 'fr', autoSend: true, enabled: false, removeFillers: false }
    );
    assert.deepEqual(sanitizeVoiceSettings({ model: '../x', language: 'klingon', autoSend: 'yes' }), {});
    assert.deepEqual(sanitizeVoiceSettings({ vocabulary: 'Llanelli ,  Cardiff\n<|endoftext|>' }), {
      vocabulary: 'Llanelli, Cardiff, endoftext',
    });
    assert.deepEqual(sanitizeVoiceSettings({ vocabulary: 42 }), {});
  });

  test('word list: tidied, capped, no special-token markers', () => {
    assert.equal(cleanVocabulary(undefined), '');
    assert.equal(cleanVocabulary(' Supabase;; Llandudno ,\r\nCwmbran '), 'Supabase, Llandudno, Cwmbran');
    assert.equal(cleanVocabulary('a<|startofprev|>b'), 'a startofprev b');
    assert.ok(cleanVocabulary('word, '.repeat(200)).length <= 400);
    assert.ok(!cleanVocabulary('word, '.repeat(200)).endsWith(','));
  });
});

describe('pause dots and phrase joins', () => {
  test('a pause reads as no pause', () => {
    const cases: [string, string][] = [
      ['So, two things... The first one is that...', 'So, two things the first one is that.'],
      ['Also... The... When I finish talking', 'Also the when I finish talking'],
      ['The... the accuracy of some words', 'The accuracy of some words'],
      ['I think... I need to fix it', 'I think I need to fix it'],
      ['Ask... Claude about it', 'Ask Claude about it'],
      ['...and then it stops', 'and then it stops'],
      ['Is that it?... Yes', 'Is that it? Yes'],
      ['It works\u2026 Then it stops', 'It works then it stops'],
      ['no dots here.', 'no dots here.'],
      ['so... , then', 'so then'],
      ['I was going to, ...', 'I was going to.'],
    ];
    for (const [input, want] of cases) assert.equal(removePauseDots(input), want, input);
  });

  test('pause dots, then fillers (the order the controller tidies in)', () => {
    const tidy = (s: string) => removeFillers(removePauseDots(s));
    assert.equal(tidy('Um... Yeah. Okay, no, it works.'), 'Yeah. Okay, no, it works.');
    assert.equal(tidy('I was going to... um... fix it.'), 'I was going to fix it.');
    assert.equal(tidy('So, um... the thing is'), 'So, the thing is');
  });

  test('phrases cut at pauses join as one sentence when the next carries on', () => {
    assert.equal(joinPhrases('', 'Hello.'), 'Hello.');
    assert.equal(joinPhrases('Hello.', ''), 'Hello.');
    assert.equal(joinPhrases('I was going to.', 'fix the bug.'), 'I was going to fix the bug.');
    assert.equal(joinPhrases('I was going to...', 'fix it.'), 'I was going to fix it.');
    assert.equal(joinPhrases('Is it done?', 'yes it is.'), 'Is it done? yes it is.');
    assert.equal(joinPhrases('I fixed it.', 'The tests pass.'), 'I fixed it. The tests pass.');
    assert.equal(joinPhrases('so we need,', 'The new one.'), 'so we need, the new one.');
    assert.equal(joinPhrases('ask', 'Claude Code.'), 'ask Claude Code.');
  });

  test('a pass made up from the prompt is spotted; loops collapse to one copy', () => {
    const prompt = `${DEFAULT_VOCABULARY}. So the thing is I want it to be better at names`;
    // what Whisper really produced for near-silence with this kind of prompt
    const echo = ' and I want it to be better at names and I want it to be better at names and I want it to be better at names and I want it';
    assert.equal(looksMadeUp(echo, prompt), true);
    assert.equal(looksMadeUp('I want it to be better at names', prompt), true);
    assert.equal(looksMadeUp('and the tests pass now.', prompt), false);
    assert.equal(looksMadeUp('No, no, no, that is wrong.', prompt), false);
    assert.equal(looksMadeUp('Claude Code.', prompt), false);
    assert.equal(collapseRepeats(echo), 'and I want it to be better at names');
    assert.equal(collapseRepeats('Fix it. Thank you. Thank you. Thank you. Thank you. Thank you.'), 'Fix it. Thank you.');
    assert.equal(collapseRepeats('no, no, no, stop'), 'no, no, no, stop');
  });

  test('Whisper prompt: word list, then the end of the dictation without its full stop', () => {
    assert.equal(whisperPrompt('', ''), `${DEFAULT_VOCABULARY}.`);
    assert.equal(whisperPrompt('Llanelli', 'I was going to.'), `${DEFAULT_VOCABULARY}, Llanelli. I was going to`);
    assert.equal(whisperPrompt('', 'Is it done?'), `${DEFAULT_VOCABULARY}. Is it done?`);
    const long = whisperPrompt('', 'word '.repeat(200) + 'end.');
    assert.ok(long.endsWith(' word end'));
    assert.ok(long.length < DEFAULT_VOCABULARY.length + 310);
    assert.ok(!/<\|/.test(whisperPrompt('', 'a <|endoftext|> b')));
  });
});

describe('live dictation helpers', () => {
  test('quietestCut lands in the pause between two loud stretches', () => {
    const sr = 16000;
    const s = new Float32Array(sr * 3);
    for (let i = 0; i < s.length; i++) {
      const t = i / sr;
      const loud = t < 1.2 || t > 1.6; // pause from 1.2 s to 1.6 s
      s[i] = loud ? 0.3 * Math.sin(2 * Math.PI * 200 * t) : 0.001 * Math.sin(2 * Math.PI * 50 * t);
    }
    const cut = quietestCut(s, sr) / sr;
    assert.ok(cut > 1.2 && cut < 1.6, String(cut));
    assert.equal(quietestCut(new Float32Array(100), sr), 100);
  });
});

describe('removeFillers', () => {
  test('drops fillers and repairs punctuation and capitals', () => {
    const cases: [string, string][] = [
      ['Um... Yeah. Okay, no, no, it works.', 'Yeah. Okay, no, no, it works.'],
      ['It works. Um... Yeah, it needs to be faster.', 'It works. Yeah, it needs to be faster.'],
      ['Um, yeah, so we should, uh, refactor it.', 'Yeah, so we should refactor it.'],
      ['It needs to be more real-time, um.', 'It needs to be more real-time.'],
      ['because uh the store', 'because the store'],
      ['Hmm? Okay. Erm... the umbrella is here, uhm, ahead of her.', 'Okay. The umbrella is here ahead of her.'],
      ['Umm, ahh, mm.', ''],
      ['Um- I think so.', 'I think so.'],
      ['why is it prompting my ums and ahs?', 'why is it prompting my ums and ahs?'],
    ];
    for (const [input, want] of cases) assert.equal(removeFillers(input), want, input);
  });
});
