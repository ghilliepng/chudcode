// RFC 6238 TOTP (Authenticator App 2FA) + Recovery Codes using WebCrypto (zero dependencies)

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const RECOVERY_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(input: string): Uint8Array<ArrayBuffer> {
  const clean = input.toUpperCase().replace(/[\s=-]+/g, '');
  const outBytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      outBytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  const buf = new Uint8Array(new ArrayBuffer(outBytes.length));
  for (let i = 0; i < outBytes.length; i++) buf[i] = outBytes[i];
  return buf;
}

export function generateTotpSecret(): string {
  const raw = new Uint8Array(20); // 160-bit RFC 4226/6238 secret
  crypto.getRandomValues(raw);
  return base32Encode(raw);
}

export function buildOtpAuthUri(email: string, secret: string, issuer = 'Chud Code'): string {
  const label = encodeURIComponent(`${issuer}:${email}`);
  const iss = encodeURIComponent(issuer);
  return `otpauth://totp/${label}?secret=${encodeURIComponent(secret)}&issuer=${iss}&algorithm=SHA1&digits=6&period=30`;
}

export async function generateTotpCode(
  secretBase32: string,
  timestampMs = Date.now(),
  stepOffset = 0
): Promise<string> {
  const secretBytes = base32Decode(secretBase32);
  const counter = Math.floor(timestampMs / 1000 / 30) + stepOffset;
  const counterBuf = new Uint8Array(new ArrayBuffer(8));
  const view = new DataView(counterBuf.buffer);
  const high = Math.floor(counter / 0x100000000);
  const low = counter >>> 0;
  view.setUint32(0, high, false);
  view.setUint32(4, low, false);

  const key = await crypto.subtle.importKey(
    'raw',
    secretBytes,
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign']
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, counterBuf));
  const offset = sig[sig.length - 1] & 0x0f;
  const binCode =
    ((sig[offset] & 0x7f) << 24) |
    ((sig[offset + 1] & 0xff) << 16) |
    ((sig[offset + 2] & 0xff) << 8) |
    (sig[offset + 3] & 0xff);
  return String(binCode % 1_000_000).padStart(6, '0');
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Returns the 30-second time step the code matched (allowing ±1 step of clock drift), or null.
 * Callers store the last accepted step so the same code can never be replayed.
 */
export async function matchTotpStep(
  secretBase32: string,
  submittedCode: string,
  timestampMs = Date.now()
): Promise<number | null> {
  const clean = (submittedCode || '').replace(/[\s-]+/g, '');
  if (!/^\d{6}$/.test(clean)) return null;
  const baseStep = Math.floor(timestampMs / 1000 / 30);
  for (const offset of [-1, 0, 1]) {
    const expected = await generateTotpCode(secretBase32, timestampMs, offset);
    if (constantTimeEqual(clean, expected)) return baseStep + offset;
  }
  return null;
}

export async function verifyTotpCode(
  secretBase32: string,
  submittedCode: string,
  timestampMs = Date.now()
): Promise<boolean> {
  return (await matchTotpStep(secretBase32, submittedCode, timestampMs)) !== null;
}

export function generateRecoveryCodes(count = 8): string[] {
  const codes: string[] = [];
  const buf = new Uint8Array(8);
  for (let i = 0; i < count; i++) {
    crypto.getRandomValues(buf);
    let chars = '';
    for (let j = 0; j < 8; j++) {
      chars += RECOVERY_ALPHABET[buf[j] % RECOVERY_ALPHABET.length];
    }
    codes.push(`${chars.slice(0, 4)}-${chars.slice(4)}`);
  }
  return codes;
}

export function normalizeRecoveryCode(raw: string): string {
  return (raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}
