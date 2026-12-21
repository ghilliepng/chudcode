import {
  buildOtpAuthUri,
  generateRecoveryCodes,
  generateTotpSecret,
  matchTotpStep,
  normalizeRecoveryCode,
} from './totp';

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  ALLOW_SIGNUPS?: string;
  INVITE_CODE?: string;
  /** Secret (wrangler secret put). Encrypts TOTP secrets + remote tokens, keys recovery-code hashes. */
  TOTP_ENC_KEY?: string;
  /** Secret (wrangler secret put). HMAC pepper over stored password hashes. Never remove once set. */
  PASSWORD_PEPPER?: string;
  /** Optional Workers rate-limit binding (wrangler.toml [[ratelimits]]): per-IP flood gate. */
  AUTH_LIMITER?: RateLimit;
}

interface UserRow {
  id: string;
  email: string;
  display_name: string;
  password_salt: string;
  password_hash: string;
  totp_secret: string | null;
  totp_pending_secret: string | null;
  totp_enabled: number;
  recovery_codes_json: string | null;
  totp_last_step: number;
  created_at: number;
}

interface MachineRow {
  id: string;
  user_id: string;
  name: string;
  platform: string;
  tunnel_url: string;
  remote_token: string;
  online: number;
  last_seen_at: number;
  created_at: number;
}

interface RateLimitRow {
  key: string;
  fail_count: number;
  window_start: number;
  locked_until: number;
}

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const CHALLENGE_TTL_MS = 5 * 60 * 1000; // 5 minutes to complete 2FA
const MACHINE_ONLINE_STALE_MS = 2 * 60 * 1000; // 2 minutes without heartbeat -> offline
// Cloudflare Workers' WebCrypto caps PBKDF2 at 100k iterations, so stored hashes are additionally
// HMAC-peppered with PASSWORD_PEPPER (when set) to make an offline D1 dump useless on its own.
const PBKDF2_ITERATIONS = 100_000;
const PEPPERED_PREFIX = 'p1$';
const RECOVERY_HMAC_PREFIX = 'h1:';
const FIELD_ENC_PREFIX = 'enc1:';
const RATE_WINDOW_MS = 15 * 60 * 1000;
const RATE_LOCK_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const LOGIN_MAX_PER_IP = 40; // password attempts per IP across all emails per window (never cleared)
const LOGIN_MAX_PER_IP_EMAIL = 6; // password attempts per IP+email per window
const LOGIN_MAX_PER_EMAIL = 30; // password attempts per email across all IPs per window
const TWO_FA_MAX_PER_USER = 10; // 2FA codes per account across all challenges per window
const TWO_FA_MAX_PER_USER_DAY = 40; // long-term cap so ~1k guesses/day can't add up over months
const TWO_FA_DAY_LOCK_MS = 6 * 60 * 60 * 1000;
const PASSWORD_REAUTH_MAX_PER_USER = 6; // password re-checks while signed in (2FA changes)
const MAX_PASSWORD_LENGTH = 1024;
const MAX_MACHINES_PER_USER = 20;
const SESSION_TOUCH_INTERVAL_MS = 5 * 60 * 1000;

const MAX_BODY_BYTES = 64 * 1024;
let lastPruneAt = 0;

// Only the PWA served from this Worker (same origin) calls the API from a browser; the desktop app
// calls it from Node (no Origin header), so no other origin needs CORS read access.
function isAllowedOrigin(request: Request, origin: string): boolean {
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get('Origin');
  if (!origin || !isAllowedOrigin(request, origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function json(request: Request, data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
      'Strict-Transport-Security': 'max-age=31536000',
      ...corsHeaders(request),
    },
  });
}

function b64uEncode(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function b64uDecode(str: string): Uint8Array<ArrayBuffer> {
  const norm = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(norm + '='.repeat((4 - (norm.length % 4)) % 4));
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function deriveTotpEncKey(rawSecret: string): Promise<CryptoKey> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rawSecret));
  return crypto.subtle.importKey('raw', hash, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function encryptTotpSecret(env: Env, secret: string): Promise<string> {
  const k = env.TOTP_ENC_KEY?.trim();
  if (!k) return secret;
  const key = await deriveTotpEncKey(k);
  const iv = new Uint8Array(new ArrayBuffer(12));
  crypto.getRandomValues(iv);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(secret)
  );
  return `enc:${b64uEncode(iv)}.${b64uEncode(new Uint8Array(ct))}`;
}

async function decryptTotpSecret(env: Env, stored: string | null): Promise<string | null> {
  if (!stored) return null;
  if (!stored.startsWith('enc:')) return stored;
  const k = env.TOTP_ENC_KEY?.trim();
  if (!k) return null;
  const parts = stored.slice(4).split('.');
  if (parts.length !== 2) return null;
  try {
    const key = await deriveTotpEncKey(k);
    const iv = b64uDecode(parts[0]);
    const ct = b64uDecode(parts[1]);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
    return new TextDecoder().decode(pt);
  } catch {
    return null;
  }
}

/** HMAC-SHA256(secret, purpose || 0x00 || data) as hex; `purpose` domain-separates uses of one secret. */
async function hmacHex(secret: string, purpose: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${purpose}\u0000${data}`));
  return bytesToHex(new Uint8Array(sig));
}

async function deriveFieldKey(rawSecret: string, purpose: string): Promise<CryptoKey> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${purpose}\u0000${rawSecret}`));
  return crypto.subtle.importKey('raw', hash, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/** AES-GCM encrypts a column value bound (AAD) to its row, when TOTP_ENC_KEY is configured. */
async function encryptField(env: Env, purpose: string, aad: string, plain: string): Promise<string> {
  const k = env.TOTP_ENC_KEY?.trim();
  if (!k || !plain) return plain;
  const key = await deriveFieldKey(k, purpose);
  const iv = new Uint8Array(new ArrayBuffer(12));
  crypto.getRandomValues(iv);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(aad) },
    key,
    new TextEncoder().encode(plain)
  );
  return `${FIELD_ENC_PREFIX}${b64uEncode(iv)}.${b64uEncode(new Uint8Array(ct))}`;
}

async function decryptField(env: Env, purpose: string, aad: string, stored: string): Promise<string> {
  if (!stored || !stored.startsWith(FIELD_ENC_PREFIX)) return stored || '';
  const k = env.TOTP_ENC_KEY?.trim();
  const parts = stored.slice(FIELD_ENC_PREFIX.length).split('.');
  if (!k || parts.length !== 2) return '';
  try {
    const key = await deriveFieldKey(k, purpose);
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: b64uDecode(parts[0]), additionalData: new TextEncoder().encode(aad) },
      key,
      b64uDecode(parts[1])
    );
    return new TextDecoder().decode(pt);
  } catch {
    return '';
  }
}

function remoteTokenAad(userId: string, machineId: string): string {
  return `${userId}\u0000${machineId}`;
}

async function hashRecoveryCode(env: Env, userId: string, normCode: string): Promise<string> {
  const k = env.TOTP_ENC_KEY?.trim();
  if (!k) return sha256Hex(normCode);
  return `${RECOVERY_HMAC_PREFIX}${await hmacHex(k, `recovery:${userId}`, normCode)}`;
}

async function pruneExpiredRows(env: Env): Promise<void> {
  const now = Date.now();
  if (now - lastPruneAt < 10 * 60 * 1000) return;
  lastPruneAt = now;
  // Keep rows for the longest window in use (the daily 2FA cap) so pruning can't reset it early.
  const rlCutoff = now - DAY_MS;
  try {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM auth_sessions WHERE expires_at < ?1').bind(now),
      env.DB.prepare('DELETE FROM login_challenges WHERE expires_at < ?1').bind(now),
      env.DB.prepare('DELETE FROM auth_rate_limits WHERE locked_until < ?1 AND window_start < ?2').bind(
        now,
        rlCutoff
      ),
    ]);
  } catch {
    // non-fatal background cleanup
  }
}

function isValidTunnelUrl(raw: string): boolean {
  if (!raw) return true;
  if (raw.length > 256 || /[\s\u0000-\u001f]/.test(raw)) return false;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && Boolean(u.hostname);
  } catch {
    return false;
  }
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function randomToken(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  let bin = '';
  for (const b of buf) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return bytesToHex(new Uint8Array(digest));
}

async function hashPassword(password: string, saltHex: string): Promise<string> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const derived = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: hexToBytes(saltHex),
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );
  return bytesToHex(new Uint8Array(derived));
}

/** The value stored in users.password_hash for a fresh PBKDF2 result (peppered when configured). */
async function toStoredPasswordHash(env: Env, pbkdf2Hex: string): Promise<string> {
  const pepper = env.PASSWORD_PEPPER?.trim();
  if (!pepper) return pbkdf2Hex;
  return `${PEPPERED_PREFIX}${await hmacHex(pepper, 'password', pbkdf2Hex)}`;
}

/**
 * Verifies a password against the stored hash (legacy plain PBKDF2 or peppered). On a correct
 * legacy match with a pepper configured, upgrades the stored hash in place (cheap HMAC, no re-derive).
 */
async function verifyPassword(env: Env, user: UserRow, password: string): Promise<boolean> {
  if (!password || password.length > MAX_PASSWORD_LENGTH) return false;
  const derived = await hashPassword(password, user.password_salt);
  const stored = user.password_hash || '';
  const pepper = env.PASSWORD_PEPPER?.trim();
  if (stored.startsWith(PEPPERED_PREFIX)) {
    if (!pepper) return false;
    const candidate = `${PEPPERED_PREFIX}${await hmacHex(pepper, 'password', derived)}`;
    return timingSafeEqualHex(candidate, stored);
  }
  if (!timingSafeEqualHex(derived, stored)) return false;
  if (pepper) {
    try {
      const upgraded = await toStoredPasswordHash(env, derived);
      await env.DB.prepare('UPDATE users SET password_hash = ?1 WHERE id = ?2 AND password_hash = ?3')
        .bind(upgraded, user.id, stored)
        .run();
      user.password_hash = upgraded;
    } catch {
      // non-fatal: retried on the next successful sign-in
    }
  }
  return true;
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function normalizeEmail(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 200;
}

// Cloudflare always sets CF-Connecting-IP and strips client-supplied copies. X-Forwarded-For is
// client-controlled, so it must never be trusted (it would let an attacker rotate rate-limit keys).
function clientIp(request: Request): string {
  return request.headers.get('CF-Connecting-IP') || 'unknown';
}

/** Cheap per-IP flood gate in front of D1 (no-op when the AUTH_LIMITER binding isn't configured). */
async function floodGate(request: Request, env: Env, bucket: string): Promise<Response | null> {
  if (!env.AUTH_LIMITER) return null;
  try {
    const { success } = await env.AUTH_LIMITER.limit({ key: `${bucket}:${clientIp(request)}` });
    if (!success) return tooMany(request, 60);
  } catch {
    // fail open: the D1-backed limits below still apply
  }
  return null;
}

/**
 * Atomically reserves one attempt for `key` BEFORE the credential is checked, so parallel
 * requests can't all slip through before failures are recorded. Clear the key on success.
 */
async function consumeAttempt(
  env: Env,
  key: string,
  maxAttempts: number,
  windowMs = RATE_WINDOW_MS,
  lockMs = RATE_LOCK_MS
): Promise<{ allowed: boolean; retrySec: number }> {
  const now = Date.now();
  // Read-only early exit while locked, so a flood against a locked key doesn't burn D1 writes.
  const locked = await env.DB.prepare('SELECT locked_until FROM auth_rate_limits WHERE key = ?1')
    .bind(key)
    .first<{ locked_until: number }>();
  if (locked && locked.locked_until > now) {
    return { allowed: false, retrySec: Math.ceil((locked.locked_until - now) / 1000) };
  }
  const row = await env.DB.prepare(
    `INSERT INTO auth_rate_limits (key, fail_count, window_start, locked_until)
     VALUES (?1, 1, ?2, 0)
     ON CONFLICT(key) DO UPDATE SET
       fail_count = CASE
         WHEN locked_until > ?2 THEN fail_count
         WHEN ?2 - window_start > ?3 THEN 1
         ELSE fail_count + 1 END,
       window_start = CASE
         WHEN locked_until > ?2 THEN window_start
         WHEN ?2 - window_start > ?3 THEN ?2
         ELSE window_start END,
       locked_until = CASE
         WHEN locked_until > ?2 THEN locked_until
         WHEN ?2 - window_start > ?3 THEN 0
         WHEN fail_count + 1 > ?4 THEN ?2 + ?5
         ELSE 0 END
     RETURNING fail_count, locked_until`
  )
    .bind(key, now, windowMs, maxAttempts, lockMs)
    .first<{ fail_count: number; locked_until: number }>();
  if (row && row.locked_until > now) {
    return { allowed: false, retrySec: Math.ceil((row.locked_until - now) / 1000) };
  }
  return { allowed: true, retrySec: 0 };
}

async function clearAttempts(env: Env, key: string): Promise<void> {
  await env.DB.prepare('DELETE FROM auth_rate_limits WHERE key = ?1').bind(key).run();
}

/** Reserves one 2FA attempt against both the short (15 min) and long (24 h) per-account budgets. */
async function consumeTwoFactorAttempt(
  env: Env,
  userId: string
): Promise<{ allowed: boolean; retrySec: number }> {
  const short = await consumeAttempt(env, `2fa:${userId}`, TWO_FA_MAX_PER_USER);
  if (!short.allowed) return short;
  return consumeAttempt(env, `2fa-day:${userId}`, TWO_FA_MAX_PER_USER_DAY, DAY_MS, TWO_FA_DAY_LOCK_MS);
}

async function clearTwoFactorAttempts(env: Env, userId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM auth_rate_limits WHERE key = ?1').bind(`2fa:${userId}`),
    env.DB.prepare('DELETE FROM auth_rate_limits WHERE key = ?1').bind(`2fa-day:${userId}`),
  ]);
}

function tooMany(request: Request, retrySec: number): Response {
  const mins = Math.max(1, Math.ceil(retrySec / 60));
  return json(request, { ok: false, error: `Too many attempts. Try again in about ${mins} min.` }, 429);
}

/** Reads at most `max` bytes of the body (chunked uploads without Content-Length included). */
async function readBodyCapped(request: Request, max: number): Promise<string | null> {
  const lenHeader = Number(request.headers.get('Content-Length') || '0');
  if (Number.isFinite(lenHeader) && lenHeader > max) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(buf);
}

async function parseBody<T extends Record<string, unknown>>(request: Request): Promise<T> {
  try {
    const text = await readBodyCapped(request, MAX_BODY_BYTES);
    if (!text) return {} as T;
    const data = JSON.parse(text);
    if (data && typeof data === 'object' && !Array.isArray(data)) return data as T;
  } catch {
    // ignore
  }
  return {} as T;
}

function extractBearerToken(request: Request): string {
  const auth = request.headers.get('Authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return '';
}

function serializeUser(u: UserRow) {
  let recoveryRemaining = 0;
  if (u.recovery_codes_json) {
    try {
      const arr = JSON.parse(u.recovery_codes_json);
      if (Array.isArray(arr)) recoveryRemaining = arr.length;
    } catch {
      // ignore
    }
  }
  return {
    id: u.id,
    email: u.email,
    displayName: u.display_name,
    totpEnabled: u.totp_enabled === 1,
    recoveryCodesRemaining: recoveryRemaining,
  };
}

async function authenticate(
  request: Request,
  env: Env
): Promise<{ user: UserRow; tokenHash: string } | null> {
  const token = extractBearerToken(request);
  if (!token || token.length < 20 || token.length > 512) return null;
  const tokenHash = await sha256Hex(token);
  const now = Date.now();

  const row = await env.DB.prepare(
    `SELECT u.id, u.email, u.display_name, u.password_salt, u.password_hash,
            u.totp_secret, u.totp_pending_secret, u.totp_enabled, u.recovery_codes_json, u.totp_last_step, u.created_at,
            s.expires_at, s.last_used_at
     FROM auth_sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?1`
  )
    .bind(tokenHash)
    .first<UserRow & { expires_at: number; last_used_at: number }>();

  if (!row) return null;
  if (row.expires_at < now) {
    await env.DB.prepare('DELETE FROM auth_sessions WHERE token_hash = ?1').bind(tokenHash).run();
    return null;
  }

  // Throttle the bookkeeping write (desktop heartbeats every ~35 s) to save D1 write quota.
  if (now - (row.last_used_at || 0) > SESSION_TOUCH_INTERVAL_MS) {
    await env.DB.prepare('UPDATE auth_sessions SET last_used_at = ?1 WHERE token_hash = ?2')
      .bind(now, tokenHash)
      .run();
  }

  return { user: row, tokenHash };
}

async function createSessionToken(
  env: Env,
  userId: string,
  deviceLabel: string
): Promise<{ token: string; expiresAt: number }> {
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  await env.DB.prepare(
    `INSERT INTO auth_sessions (token_hash, user_id, device_label, created_at, last_used_at, expires_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)`
  )
    .bind(tokenHash, userId, deviceLabel.slice(0, 80) || 'Device', now, now, expiresAt)
    .run();
  return { token, expiresAt };
}

async function verifyTotpOrRecovery(
  env: Env,
  user: UserRow,
  code: string
): Promise<{ ok: boolean; usedRecoveryCode?: boolean }> {
  const plainTotpSecret = await decryptTotpSecret(env, user.totp_secret);
  if (plainTotpSecret) {
    const step = await matchTotpStep(plainTotpSecret, code);
    if (step !== null) {
      // Each code is single-use: only accept a time step newer than the last accepted one.
      const res = await env.DB.prepare(
        'UPDATE users SET totp_last_step = ?1 WHERE id = ?2 AND totp_last_step < ?1'
      )
        .bind(step, user.id)
        .run();
      const ok = (res.meta?.changes ?? 0) === 1;
      // Opportunistically encrypt a secret stored before TOTP_ENC_KEY was configured.
      if (ok && env.TOTP_ENC_KEY?.trim() && user.totp_secret && !user.totp_secret.startsWith('enc:')) {
        try {
          const enc = await encryptTotpSecret(env, plainTotpSecret);
          await env.DB.prepare('UPDATE users SET totp_secret = ?1 WHERE id = ?2 AND totp_secret = ?3')
            .bind(enc, user.id, user.totp_secret)
            .run();
        } catch {
          // non-fatal
        }
      }
      return { ok };
    }
  }
  const norm = normalizeRecoveryCode(code);
  if (norm.length === 8 && user.recovery_codes_json) {
    try {
      const hashes = JSON.parse(user.recovery_codes_json) as string[];
      if (Array.isArray(hashes) && hashes.length > 0) {
        // Codes minted with TOTP_ENC_KEY set are keyed HMACs ("h1:"); older ones are bare SHA-256.
        const legacyHash = await sha256Hex(norm);
        const keyedHash = env.TOTP_ENC_KEY?.trim() ? await hashRecoveryCode(env, user.id, norm) : '';
        const matchIdx = hashes.findIndex((h) =>
          typeof h === 'string' && h.startsWith(RECOVERY_HMAC_PREFIX)
            ? Boolean(keyedHash) && timingSafeEqualHex(h, keyedHash)
            : timingSafeEqualHex(h, legacyHash)
        );
        if (matchIdx >= 0) {
          const remaining = JSON.stringify(hashes.filter((_, idx) => idx !== matchIdx));
          // Compare-and-swap so two parallel requests can't both spend the same recovery code.
          const res = await env.DB.prepare(
            'UPDATE users SET recovery_codes_json = ?1 WHERE id = ?2 AND recovery_codes_json = ?3'
          )
            .bind(remaining, user.id, user.recovery_codes_json)
            .run();
          if ((res.meta?.changes ?? 0) !== 1) return { ok: false };
          user.recovery_codes_json = remaining;
          return { ok: true, usedRecoveryCode: true };
        }
      }
    } catch {
      // ignore
    }
  }
  return { ok: false };
}

async function checkPasswordWithLimit(
  env: Env,
  user: UserRow,
  password: string
): Promise<{ ok: boolean; retrySec?: number }> {
  const key = `reauth:${user.id}`;
  const slot = await consumeAttempt(env, key, PASSWORD_REAUTH_MAX_PER_USER);
  if (!slot.allowed) return { ok: false, retrySec: slot.retrySec };
  if (!(await verifyPassword(env, user, password))) return { ok: false };
  await clearAttempts(env, key);
  return { ok: true };
}

async function serializeMachine(env: Env, m: MachineRow, now: number) {
  const fresh = m.online === 1 && now - m.last_seen_at <= MACHINE_ONLINE_STALE_MS && Boolean(m.tunnel_url);
  return {
    id: m.id,
    name: m.name,
    platform: m.platform,
    tunnelUrl: m.tunnel_url,
    remoteToken: await decryptField(env, 'remote-token', remoteTokenAad(m.user_id, m.id), m.remote_token),
    online: fresh,
    lastSeenAt: m.last_seen_at,
  };
}

async function listUserMachines(env: Env, userId: string) {
  const now = Date.now();
  const res = await env.DB.prepare(
    `SELECT id, user_id, name, platform, tunnel_url, remote_token, online, last_seen_at, created_at
     FROM machines
     WHERE user_id = ?1
     ORDER BY online DESC, last_seen_at DESC`
  )
    .bind(userId)
    .all<MachineRow>();
  return Promise.all((res.results || []).map((m) => serializeMachine(env, m, now)));
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (request.method === 'OPTIONS' && pathname.startsWith('/connect/')) {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    if (pathname.startsWith('/connect/')) {
      try {
        if (pathname === '/connect/health' && request.method === 'GET') {
          const signupsAllowed = (env.ALLOW_SIGNUPS || 'true').toLowerCase() !== 'false';
          return json(request, {
            ok: true,
            service: 'chud-connect',
            twoFactorSupported: true,
            signupsAllowed,
            inviteRequired: Boolean(env.INVITE_CODE),
          });
        }

        // Register a new Chud Code Account
        if (pathname === '/connect/register' && request.method === 'POST') {
          const signupsAllowed = (env.ALLOW_SIGNUPS || 'true').toLowerCase() !== 'false';
          if (!signupsAllowed) {
            return json(request, { ok: false, error: 'New signups are disabled on this Chud Connect server.' }, 403);
          }

          const regGate = await floodGate(request, env, 'register');
          if (regGate) return regGate;
          const regRl = await consumeAttempt(env, `register:${clientIp(request)}`, 10);
          if (!regRl.allowed) return tooMany(request, regRl.retrySec);

          const body = await parseBody<{
            email?: string;
            password?: string;
            displayName?: string;
            deviceLabel?: string;
            inviteCode?: string;
          }>(request);

          if (env.INVITE_CODE) {
            const [gotHash, expectedHash] = await Promise.all([
              sha256Hex(String(body.inviteCode || '').trim()),
              sha256Hex(env.INVITE_CODE.trim()),
            ]);
            if (!timingSafeEqualHex(gotHash, expectedHash)) {
              return json(request, { ok: false, error: 'Invalid invite code.' }, 403);
            }
          }

          const email = normalizeEmail(body.email);
          const password = typeof body.password === 'string' ? body.password : '';
          const displayName =
            typeof body.displayName === 'string' && body.displayName.trim()
              ? body.displayName.trim().slice(0, 64)
              : email.split('@')[0] || 'User';

          if (!isValidEmail(email)) {
            return json(request, { ok: false, error: 'Please enter a valid email address.' }, 400);
          }
          if (password.length < 8) {
            return json(request, { ok: false, error: 'Password must be at least 8 characters.' }, 400);
          }
          if (password.length > MAX_PASSWORD_LENGTH) {
            return json(request, { ok: false, error: 'Password is too long.' }, 400);
          }

          const existing = await env.DB.prepare('SELECT id FROM users WHERE email = ?1')
            .bind(email)
            .first<{ id: string }>();
          if (existing) {
            return json(request, { ok: false, error: 'Unable to register with these details.' }, 400);
          }

          const saltBuf = new Uint8Array(16);
          crypto.getRandomValues(saltBuf);
          const saltHex = bytesToHex(saltBuf);
          const passwordHash = await toStoredPasswordHash(env, await hashPassword(password, saltHex));
          const userId = crypto.randomUUID();
          const now = Date.now();

          await env.DB.prepare(
            `INSERT INTO users (id, email, display_name, password_salt, password_hash, totp_enabled, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6)`
          )
            .bind(userId, email, displayName, saltHex, passwordHash, now)
            .run();

          const deviceLabel =
            typeof body.deviceLabel === 'string' && body.deviceLabel.trim()
              ? body.deviceLabel.trim()
              : request.headers.get('User-Agent')?.slice(0, 60) || 'Device';
          const session = await createSessionToken(env, userId, deviceLabel);

          return json(
            request,
            {
              ok: true,
              token: session.token,
              expiresAt: session.expiresAt,
              user: { id: userId, email, displayName, totpEnabled: false, recoveryCodesRemaining: 0 },
              machines: [],
            },
            201
          );
        }

        // Sign in Step 1: Email + Password (returns 2FA challenge when TOTP is enabled)
        if (pathname === '/connect/login' && request.method === 'POST') {
          const body = await parseBody<{
            email?: string;
            password?: string;
            deviceLabel?: string;
          }>(request);

          const email = normalizeEmail(body.email);
          const password = typeof body.password === 'string' ? body.password : '';
          if (!email || !password) {
            return json(request, { ok: false, error: 'Email and password are required.' }, 400);
          }

          const loginGate = await floodGate(request, env, 'login');
          if (loginGate) return loginGate;

          // Per-IP budget across all emails (password spraying); deliberately not cleared on success.
          const rlIp = await consumeAttempt(env, `login-ip:${clientIp(request)}`, LOGIN_MAX_PER_IP);
          if (!rlIp.allowed) return tooMany(request, rlIp.retrySec);

          const rlKey = `login:${clientIp(request)}:${email}`;
          const rlEmailKey = `login-email:${email}`;
          const rl = await consumeAttempt(env, rlKey, LOGIN_MAX_PER_IP_EMAIL);
          if (!rl.allowed) return tooMany(request, rl.retrySec);
          const rlEmail = await consumeAttempt(env, rlEmailKey, LOGIN_MAX_PER_EMAIL);
          if (!rlEmail.allowed) return tooMany(request, rlEmail.retrySec);

          const user = await env.DB.prepare(
            `SELECT id, email, display_name, password_salt, password_hash,
                    totp_secret, totp_pending_secret, totp_enabled, recovery_codes_json, totp_last_step, created_at
             FROM users WHERE email = ?1`
          )
            .bind(email)
            .first<UserRow>();

          if (!user) {
            // Spend the same PBKDF2 time so response timing doesn't reveal which emails exist.
            if (password.length <= MAX_PASSWORD_LENGTH) {
              await hashPassword(password, '00000000000000000000000000000000');
            }
            return json(request, { ok: false, error: 'Invalid email or password.' }, 401);
          }

          if (!(await verifyPassword(env, user, password))) {
            return json(request, { ok: false, error: 'Invalid email or password.' }, 401);
          }

          await clearAttempts(env, rlKey);
          await clearAttempts(env, rlEmailKey);
          await pruneExpiredRows(env);

          const deviceLabel =
            typeof body.deviceLabel === 'string' && body.deviceLabel.trim()
              ? body.deviceLabel.trim().slice(0, 80)
              : request.headers.get('User-Agent')?.slice(0, 60) || 'Device';

          if (user.totp_enabled === 1 && user.totp_secret) {
            const challengeToken = randomToken(32);
            const challengeHash = await sha256Hex(challengeToken);
            const now = Date.now();
            await env.DB.prepare(
              `INSERT INTO login_challenges (token_hash, user_id, device_label, attempts, created_at, expires_at)
               VALUES (?1, ?2, ?3, 0, ?4, ?5)`
            )
              .bind(challengeHash, user.id, deviceLabel, now, now + CHALLENGE_TTL_MS)
              .run();

            // Only the email the caller already typed: no account id / profile before 2FA passes.
            return json(request, {
              ok: true,
              requiresTwoFactor: true,
              challengeToken,
              user: { email: user.email },
            });
          }

          const session = await createSessionToken(env, user.id, deviceLabel);
          const machines = await listUserMachines(env, user.id);

          return json(request, {
            ok: true,
            token: session.token,
            expiresAt: session.expiresAt,
            user: serializeUser(user),
            machines,
          });
        }

        // Sign in Step 2: Verify 6-digit TOTP or Recovery Code
        if (pathname === '/connect/login/2fa' && request.method === 'POST') {
          const body = await parseBody<{
            challengeToken?: string;
            code?: string;
          }>(request);

          const twoFaGate = await floodGate(request, env, 'login-2fa');
          if (twoFaGate) return twoFaGate;

          const challengeToken = typeof body.challengeToken === 'string' ? body.challengeToken.trim() : '';
          const code = typeof body.code === 'string' ? body.code.trim().slice(0, 64) : '';
          if (!challengeToken || !code || challengeToken.length > 512) {
            return json(request, { ok: false, error: '2FA code is required.' }, 400);
          }

          const challengeHash = await sha256Hex(challengeToken);
          const now = Date.now();
          const ch = await env.DB.prepare(
            `SELECT c.token_hash, c.user_id, c.device_label, c.attempts, c.expires_at,
                    u.id, u.email, u.display_name, u.password_salt, u.password_hash,
                    u.totp_secret, u.totp_pending_secret, u.totp_enabled, u.recovery_codes_json, u.totp_last_step, u.created_at
             FROM login_challenges c
             JOIN users u ON u.id = c.user_id
             WHERE c.token_hash = ?1`
          )
            .bind(challengeHash)
            .first<UserRow & { token_hash: string; device_label: string; attempts: number; expires_at: number }>();

          if (!ch || ch.expires_at < now) {
            if (ch) {
              await env.DB.prepare('DELETE FROM login_challenges WHERE token_hash = ?1')
                .bind(challengeHash)
                .run();
            }
            return json(request, { ok: false, error: '2FA challenge expired. Please sign in again.' }, 401);
          }

          // Reserve one attempt on this challenge atomically (max 5 per challenge)...
          const reserved = await env.DB.prepare(
            'UPDATE login_challenges SET attempts = attempts + 1 WHERE token_hash = ?1 AND attempts < 5 RETURNING attempts'
          )
            .bind(challengeHash)
            .first<{ attempts: number }>();
          if (!reserved) {
            await env.DB.prepare('DELETE FROM login_challenges WHERE token_hash = ?1')
              .bind(challengeHash)
              .run();
            return json(request, { ok: false, error: 'Too many invalid 2FA codes. Please sign in again.' }, 429);
          }

          // ...and one on the account, so starting fresh challenges can't be used to keep guessing.
          const slot = await consumeTwoFactorAttempt(env, ch.id);
          if (!slot.allowed) return tooMany(request, slot.retrySec);

          const verified = await verifyTotpOrRecovery(env, ch, code);
          if (!verified.ok) {
            return json(request, { ok: false, error: 'Invalid 2FA or recovery code.' }, 401);
          }
          await clearTwoFactorAttempts(env, ch.id);

          // Single-use challenge: only the request that actually deletes it gets a session.
          const consumed = await env.DB.prepare('DELETE FROM login_challenges WHERE token_hash = ?1')
            .bind(challengeHash)
            .run();
          if ((consumed.meta?.changes ?? 0) !== 1) {
            return json(request, { ok: false, error: '2FA challenge expired. Please sign in again.' }, 401);
          }

          const session = await createSessionToken(env, ch.id, ch.device_label);
          const machines = await listUserMachines(env, ch.id);

          return json(request, {
            ok: true,
            token: session.token,
            expiresAt: session.expiresAt,
            usedRecoveryCode: Boolean(verified.usedRecoveryCode),
            user: serializeUser(ch),
            machines,
          });
        }

        // Everything below requires authentication
        const auth = await authenticate(request, env);
        if (!auth) {
          return json(request, { ok: false, error: 'Unauthorized' }, 401);
        }

        if (pathname === '/connect/logout' && request.method === 'POST') {
          await env.DB.prepare('DELETE FROM auth_sessions WHERE token_hash = ?1')
            .bind(auth.tokenHash)
            .run();
          return json(request, { ok: true });
        }

        // Sign out every other device signed in to this account (keeps the caller signed in)
        if (pathname === '/connect/sessions/revoke-others' && request.method === 'POST') {
          const res = await env.DB.prepare(
            'DELETE FROM auth_sessions WHERE user_id = ?1 AND token_hash != ?2'
          )
            .bind(auth.user.id, auth.tokenHash)
            .run();
          return json(request, { ok: true, revoked: res.meta?.changes ?? 0 });
        }

        if (pathname === '/connect/me' && request.method === 'GET') {
          const machines = await listUserMachines(env, auth.user.id);
          return json(request, {
            ok: true,
            user: serializeUser(auth.user),
            machines,
          });
        }

        // 2FA Enrollment Step 1: Generate pending secret & otpauth:// URI
        if (pathname === '/connect/2fa/setup' && request.method === 'POST') {
          const body = await parseBody<{ password?: string; code?: string }>(request);
          const pw = await checkPasswordWithLimit(
            env,
            auth.user,
            typeof body.password === 'string' ? body.password : ''
          );
          if (pw.retrySec) return tooMany(request, pw.retrySec);
          if (!pw.ok) return json(request, { ok: false, error: 'Incorrect password.' }, 401);
          if (auth.user.totp_enabled === 1) {
            const slot = await consumeTwoFactorAttempt(env, auth.user.id);
            if (!slot.allowed) return tooMany(request, slot.retrySec);
            const verified = await verifyTotpOrRecovery(
              env,
              auth.user,
              typeof body.code === 'string' ? body.code.trim() : ''
            );
            if (!verified.ok) {
              return json(request, { ok: false, error: 'Enter your current 2FA code to replace it.' }, 401);
            }
            await clearTwoFactorAttempts(env, auth.user.id);
          }
          const secret = generateTotpSecret();
          const storedPending = await encryptTotpSecret(env, secret);
          await env.DB.prepare('UPDATE users SET totp_pending_secret = ?1 WHERE id = ?2')
            .bind(storedPending, auth.user.id)
            .run();
          const otpauthUri = buildOtpAuthUri(auth.user.email, secret, 'Chud Code');
          return json(request, {
            ok: true,
            secret,
            otpauthUri,
          });
        }

        // 2FA Enrollment Step 2: Verify 6-digit code from Authenticator app & mint 8 recovery codes
        if (pathname === '/connect/2fa/enable' && request.method === 'POST') {
          const body = await parseBody<{ code?: string }>(request);
          const code = typeof body.code === 'string' ? body.code.trim() : '';
          const pending = await decryptTotpSecret(env, auth.user.totp_pending_secret);
          if (!pending) {
            return json(request, { ok: false, error: 'Start 2FA setup first.' }, 400);
          }
          const slot = await consumeTwoFactorAttempt(env, auth.user.id);
          if (!slot.allowed) return tooMany(request, slot.retrySec);
          const enableStep = await matchTotpStep(pending, code);
          if (enableStep === null) {
            return json(
              request,
              { ok: false, error: 'Invalid 6-digit code. Check your authenticator app and try again.' },
              400
            );
          }
          await clearTwoFactorAttempts(env, auth.user.id);

          const recoveryCodes = generateRecoveryCodes(8);
          const recoveryHashes = await Promise.all(
            recoveryCodes.map((c) => hashRecoveryCode(env, auth.user.id, normalizeRecoveryCode(c)))
          );
          const storedSecret = await encryptTotpSecret(env, pending);

          await env.DB.prepare(
            `UPDATE users
             SET totp_secret = ?1, totp_pending_secret = NULL, totp_enabled = 1, recovery_codes_json = ?2,
                 totp_last_step = ?4
             WHERE id = ?3`
          )
            .bind(storedSecret, JSON.stringify(recoveryHashes), auth.user.id, enableStep)
            .run();

          return json(request, {
            ok: true,
            totpEnabled: true,
            recoveryCodes,
          });
        }

        // Disable 2FA (requires current password + current TOTP/recovery code)
        if (pathname === '/connect/2fa/disable' && request.method === 'POST') {
          const body = await parseBody<{ password?: string; code?: string }>(request);
          const password = typeof body.password === 'string' ? body.password : '';
          const code = typeof body.code === 'string' ? body.code.trim() : '';

          const pw = await checkPasswordWithLimit(env, auth.user, password);
          if (pw.retrySec) return tooMany(request, pw.retrySec);
          if (!pw.ok) return json(request, { ok: false, error: 'Incorrect password.' }, 401);

          if (auth.user.totp_enabled === 1) {
            const slot = await consumeTwoFactorAttempt(env, auth.user.id);
            if (!slot.allowed) return tooMany(request, slot.retrySec);
            const verified = await verifyTotpOrRecovery(env, auth.user, code);
            if (!verified.ok) {
              return json(request, { ok: false, error: 'Invalid 2FA or recovery code.' }, 401);
            }
            await clearTwoFactorAttempts(env, auth.user.id);
          }

          await env.DB.prepare(
            `UPDATE users
             SET totp_secret = NULL, totp_pending_secret = NULL, totp_enabled = 0, recovery_codes_json = NULL
             WHERE id = ?1`
          )
            .bind(auth.user.id)
            .run();

          return json(request, { ok: true, totpEnabled: false });
        }

        // Register or update desktop PC + current Cloudflare tunnel URL
        if (
          (pathname === '/connect/machines/register' || pathname === '/connect/machines/heartbeat') &&
          request.method === 'POST'
        ) {
          const body = await parseBody<{
            machineId?: string;
            name?: string;
            platform?: string;
            tunnelUrl?: string;
            remoteToken?: string;
            online?: boolean;
          }>(request);

          const machineId =
            typeof body.machineId === 'string' && body.machineId.trim()
              ? body.machineId.trim().slice(0, 80)
              : crypto.randomUUID();
          const name =
            typeof body.name === 'string' && body.name.trim()
              ? body.name.trim().slice(0, 80)
              : 'My PC';
          const platform =
            typeof body.platform === 'string' && body.platform.trim()
              ? body.platform.trim().slice(0, 32)
              : 'windows';
          const tunnelUrl =
            typeof body.tunnelUrl === 'string' ? body.tunnelUrl.trim().replace(/\/+$/, '') : '';
          if (!isValidTunnelUrl(tunnelUrl)) {
            return json(request, { ok: false, error: 'Invalid tunnel URL (https:// required).' }, 400);
          }
          const remoteToken =
            typeof body.remoteToken === 'string' ? body.remoteToken.trim().slice(0, 256) : '';
          const online = body.online === false || !tunnelUrl ? 0 : 1;
          const now = Date.now();
          await pruneExpiredRows(env);

          const existing = await env.DB.prepare(
            'SELECT id, user_id FROM machines WHERE id = ?1'
          )
            .bind(machineId)
            .first<{ id: string; user_id: string }>();

          if (existing && existing.user_id !== auth.user.id) {
            return json(request, { ok: false, error: 'Machine ID belongs to another account.' }, 403);
          }

          // The pairing-gate token is stored encrypted (bound to user + machine) when TOTP_ENC_KEY is set.
          const storedRemoteToken = await encryptField(
            env,
            'remote-token',
            remoteTokenAad(auth.user.id, machineId),
            remoteToken
          );

          if (existing) {
            await env.DB.prepare(
              `UPDATE machines
               SET name = ?1, platform = ?2, tunnel_url = ?3, remote_token = ?4, online = ?5, last_seen_at = ?6
               WHERE id = ?7 AND user_id = ?8`
            )
              .bind(name, platform, tunnelUrl, storedRemoteToken, online, now, machineId, auth.user.id)
              .run();
          } else {
            const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM machines WHERE user_id = ?1')
              .bind(auth.user.id)
              .first<{ n: number }>();
            if ((count?.n ?? 0) >= MAX_MACHINES_PER_USER) {
              return json(
                request,
                { ok: false, error: 'Too many PCs on this account. Remove an old one from the phone app first.' },
                409
              );
            }
            await env.DB.prepare(
              `INSERT INTO machines (id, user_id, name, platform, tunnel_url, remote_token, online, last_seen_at, created_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`
            )
              .bind(machineId, auth.user.id, name, platform, tunnelUrl, storedRemoteToken, online, now, now)
              .run();
          }

          return json(request, {
            ok: true,
            machine: {
              id: machineId,
              name,
              platform,
              tunnelUrl,
              online: online === 1,
              lastSeenAt: now,
            },
          });
        }

        if (pathname === '/connect/machines/offline' && request.method === 'POST') {
          const body = await parseBody<{ machineId?: string }>(request);
          const machineId = typeof body.machineId === 'string' ? body.machineId.trim() : '';
          if (machineId) {
            await env.DB.prepare(
              'UPDATE machines SET online = 0, last_seen_at = ?1 WHERE id = ?2 AND user_id = ?3'
            )
              .bind(Date.now(), machineId, auth.user.id)
              .run();
          }
          return json(request, { ok: true });
        }

        const delMatch = /^\/connect\/machines\/([^/]+)$/.exec(pathname);
        if (delMatch && request.method === 'DELETE') {
          let machineId = '';
          try {
            machineId = decodeURIComponent(delMatch[1]);
          } catch {
            return json(request, { ok: false, error: 'Invalid machine id.' }, 400);
          }
          await env.DB.prepare('DELETE FROM machines WHERE id = ?1 AND user_id = ?2')
            .bind(machineId, auth.user.id)
            .run();
          return json(request, { ok: true });
        }

        return json(request, { ok: false, error: 'Not found' }, 404);
      } catch {
        return json(request, { ok: false, error: 'Internal server error' }, 500);
      }
    }

    // Serve the permanent Chud Code Mobile PWA static assets
    return env.ASSETS.fetch(request);
  },
};
