// Big PNGs in the chat are drawn from smaller cached copies (full-size screenshots stutter scrolling).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ThumbnailService,
  dprBucket,
  isOpaqueBitmap,
  readImageInfo,
  readJpegInfo,
  readPngInfo,
  readWebpInfo,
  thumbTargetSize,
  type ThumbEncoder,
} from '../../electron/imageThumbs';
import { tempDir } from '../helpers/tmp';

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
}

/** Just enough of a PNG for the header reader (signature, IHDR, optional acTL, IDAT). */
function fakePng(width: number, height: number, opts: { animated?: boolean; extra?: number } = {}): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('tEXt', Buffer.alloc(opts.extra || 10, 0x41)),
    ...(opts.animated ? [chunk('acTL', Buffer.alloc(8))] : []),
    chunk('IDAT', Buffer.alloc(64, 1)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function countingEncoder(result: 'jpg' | 'png' | null = 'jpg') {
  const calls: string[] = [];
  const encoder: ThumbEncoder = (_src, w, h) => {
    calls.push(`${w}x${h}`);
    return result ? { data: Buffer.from(`thumb ${w}x${h}`), ext: result } : null;
  };
  return { calls, encoder };
}

test('PNG header: size, animation, and anything else is not a PNG', () => {
  assert.deepEqual(readPngInfo(fakePng(3000, 2124)), { width: 3000, height: 2124, animated: false });
  assert.deepEqual(readPngInfo(fakePng(64, 32, { animated: true })), { width: 64, height: 32, animated: true });
  assert.equal(readPngInfo(Buffer.from('GIF89a................................')), null);
  assert.equal(readPngInfo(fakePng(0, 10)), null, 'zero size');
  assert.equal(readPngInfo(fakePng(10, 10).subarray(0, 20)), null, 'cut short');
});

test('DPI scale buckets', () => {
  assert.equal(dprBucket(1), 1);
  assert.equal(dprBucket(1.25), 1.5);
  assert.equal(dprBucket(2), 2);
  assert.equal(dprBucket(0.5), 1);
  assert.equal(dprBucket(7), 3);
  assert.equal(dprBucket(Number.NaN), 1);
  assert.equal(dprBucket('2'), 1);
});

test('copy size: fits the chat card, covers the grid tile, skips images already about that size', () => {
  assert.equal(thumbTargetSize(826, 493, 'inline', 1), null, 'the median pasted screenshot is shown as is');
  assert.deepEqual(thumbTargetSize(3000, 2124, 'inline', 1), { width: 621, height: 440 });
  assert.deepEqual(thumbTargetSize(3000, 2124, 'inline', 2), { width: 1243, height: 880 });
  assert.deepEqual(thumbTargetSize(3870, 1226, 'inline', 1), { width: 760, height: 241 });
  assert.deepEqual(thumbTargetSize(3000, 2124, 'tile', 1), { width: 445, height: 315 });
  assert.deepEqual(thumbTargetSize(1536, 2752, 'tile', 1), { width: 420, height: 753 });
  assert.equal(thumbTargetSize(500, 400, 'tile', 1), null, 'within 75% of the tile');
});

test('opaque bitmaps can be JPEG', () => {
  assert.equal(isOpaqueBitmap(Buffer.from([1, 2, 3, 255, 4, 5, 6, 255])), true);
  assert.equal(isOpaqueBitmap(Buffer.from([1, 2, 3, 255, 4, 5, 6, 254])), false);
});

test('a big PNG gets one cached copy; small, animated and non-PNG images are shown as they are', async () => {
  const dir = tempDir('thumbs');
  const big = path.join(dir, 'big.png');
  const small = path.join(dir, 'small.png');
  const anim = path.join(dir, 'anim.png');
  const jpg = path.join(dir, 'photo.jpg');
  fs.writeFileSync(big, fakePng(3000, 2124));
  fs.writeFileSync(small, fakePng(826, 493));
  fs.writeFileSync(anim, fakePng(3000, 2124, { animated: true }));
  fs.writeFileSync(jpg, Buffer.alloc(2048, 7));
  const { calls, encoder } = countingEncoder();
  const svc = new ThumbnailService({ dir: path.join(dir, 'cache'), encoder, yieldMs: 0 });

  const first = await svc.getThumbnail(big, 'inline', 1);
  assert.notEqual(first, big);
  assert.equal(path.dirname(first), path.join(dir, 'cache'));
  assert.match(first, /\.jpg$/);
  assert.equal(fs.readFileSync(first, 'utf8'), 'thumb 621x440');
  assert.equal(await svc.getThumbnail(big, 'inline', 1), first, 'cached');
  assert.deepEqual(calls, ['621x440'], 'encoded once');

  const tile = await svc.getThumbnail(big, 'tile', 1);
  assert.notEqual(tile, first, 'each kind has its own copy');
  assert.equal(await svc.getThumbnail(big, 'inline', 1.1), await svc.getThumbnail(big, 'inline', 1.5), 'same DPI bucket');

  calls.length = 0;
  assert.equal(await svc.getThumbnail(small, 'inline', 1), small);
  assert.equal(await svc.getThumbnail(anim, 'inline', 1), anim);
  assert.equal(await svc.getThumbnail(jpg, 'inline', 1), jpg);
  assert.equal(await svc.getThumbnail(path.join(dir, 'missing.png'), 'inline', 1), path.join(dir, 'missing.png'));
  assert.deepEqual(calls, [], 'nothing decoded');
});

test('asking for the same copy at once encodes it once', async () => {
  const dir = tempDir('thumbs-dupe');
  const big = path.join(dir, 'big.png');
  fs.writeFileSync(big, fakePng(2560, 1440));
  const { calls, encoder } = countingEncoder();
  const svc = new ThumbnailService({ dir: path.join(dir, 'cache'), encoder, yieldMs: 0 });
  const got = await Promise.all([1, 2, 3, 4].map(() => svc.getThumbnail(big, 'inline', 1)));
  assert.equal(new Set(got).size, 1);
  assert.equal(calls.length, 1);
});

test('an overwritten file gets a new copy; a failed decode shows the original', async () => {
  const dir = tempDir('thumbs-change');
  const big = path.join(dir, 'render.png');
  fs.writeFileSync(big, fakePng(3000, 2000));
  const { encoder } = countingEncoder('png');
  const svc = new ThumbnailService({ dir: path.join(dir, 'cache'), encoder, yieldMs: 0 });
  const before = await svc.getThumbnail(big, 'inline', 1);
  assert.match(before, /\.png$/, 'copies with transparency stay PNG');
  fs.writeFileSync(big, fakePng(3000, 1500, { extra: 40 }));
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(big, later, later);
  const after = await svc.getThumbnail(big, 'inline', 1);
  assert.notEqual(after, before);
  assert.equal(fs.readFileSync(after, 'utf8'), 'thumb 760x380');

  const failing = new ThumbnailService({ dir: path.join(dir, 'cache2'), encoder: countingEncoder(null).encoder, yieldMs: 0 });
  assert.equal(await failing.getThumbnail(big, 'inline', 1), big);
  assert.equal(fs.existsSync(path.join(dir, 'cache2')), false, 'nothing written');
});

test('pruning drops copies unused for 60 days and old leftovers, keeps recent ones', async () => {
  const dir = tempDir('thumbs-prune');
  const now = Date.now();
  const put = (name: string, ageDays: number) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, 'x');
    const t = new Date(now - ageDays * 86_400_000);
    fs.utimesSync(p, t, t);
    return p;
  };
  const fresh = put('a.jpg', 1);
  const old = put('b.jpg', 61);
  const oldTmp = put('c.jpg.1.ab.tmp', 1);
  const newTmp = put('d.jpg.1.cd.tmp', 0);
  const svc = new ThumbnailService({ dir, yieldMs: 0 });
  assert.equal(await svc.prune(now), 2);
  assert.equal(fs.existsSync(fresh), true);
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(oldTmp), false);
  assert.equal(fs.existsSync(newTmp), true, 'may still be being written');
  assert.equal(await new ThumbnailService({ dir: path.join(dir, 'nope') }).prune(now), 0);
});

function fakeJpeg(width: number, height: number): Buffer {
  // SOI + APP0 (length 4) + SOF0 (length 11, precision 8, height, width, 3 components)
  const sof = Buffer.alloc(13);
  sof[0] = 0xff;
  sof[1] = 0xc0;
  sof.writeUInt16BE(11, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3;
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]), sof]);
}

function fakeWebpVp8x(width: number, height: number, animated: boolean): Buffer {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(22, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8X', 12, 'ascii');
  buf.writeUInt32LE(10, 16);
  buf[20] = animated ? 0x02 : 0x00;
  const w1 = width - 1;
  const h1 = height - 1;
  buf[24] = w1 & 0xff;
  buf[25] = (w1 >> 8) & 0xff;
  buf[26] = (w1 >> 16) & 0xff;
  buf[27] = h1 & 0xff;
  buf[28] = (h1 >> 8) & 0xff;
  buf[29] = (h1 >> 16) & 0xff;
  return buf;
}

test('large static JPEG and WebP are shrunk; animated WebP is skipped', async () => {
  assert.deepEqual(readJpegInfo(fakeJpeg(4096, 4096)), { width: 4096, height: 4096, animated: false });
  assert.equal(readJpegInfo(Buffer.alloc(2048, 7)), null);
  assert.deepEqual(readWebpInfo(fakeWebpVp8x(2560, 1440, false)), { width: 2560, height: 1440, animated: false });
  assert.deepEqual(readWebpInfo(fakeWebpVp8x(2560, 1440, true)), { width: 2560, height: 1440, animated: true });
  assert.deepEqual(readImageInfo(fakeJpeg(4096, 2048)), { width: 4096, height: 2048, animated: false });

  const dir = tempDir('thumbs-jpg-webp');
  const bigJpg = path.join(dir, 'render.jpg');
  const bigWebp = path.join(dir, 'sheet.webp');
  const animWebp = path.join(dir, 'anim.webp');
  fs.writeFileSync(bigJpg, fakeJpeg(4096, 4096));
  fs.writeFileSync(bigWebp, fakeWebpVp8x(2560, 1440, false));
  fs.writeFileSync(animWebp, fakeWebpVp8x(2560, 1440, true));

  const { calls, encoder } = countingEncoder('jpg');
  const svc = new ThumbnailService({ dir: path.join(dir, 'cache'), encoder, yieldMs: 0 });
  const gotJpg = await svc.getThumbnail(bigJpg, 'inline', 1);
  assert.notEqual(gotJpg, bigJpg);
  assert.equal(fs.readFileSync(gotJpg, 'utf8'), 'thumb 440x440');

  const gotWebp = await svc.getThumbnail(bigWebp, 'inline', 1);
  assert.notEqual(gotWebp, bigWebp);
  assert.equal(fs.readFileSync(gotWebp, 'utf8'), 'thumb 760x428');

  assert.equal(await svc.getThumbnail(animWebp, 'inline', 1), animWebp);
  assert.deepEqual(calls, ['440x440', '760x428']);
});
