import { createHmac, randomBytes, timingSafeEqual } from "crypto";
import QRCode from "qrcode";
import { getRedis } from "./redis";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const TOTP_PERIOD_SEC = 30;
const SETUP_PREFIX = "gatepass:totp-setup:";
const USED_STEP_PREFIX = "gatepass:totp-used:";
const FAIL_PREFIX = "gatepass:totp-fail:";
const SETUP_TTL_SEC = 15 * 60;
const MAX_VERIFY_ATTEMPTS = 5;

interface PendingTotpSetup {
  secret: string;
  attempts: number;
}

function normalizeEntry(entry: string): string {
  return entry.trim().toLowerCase();
}

function encodeBase32(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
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

function decodeBase32(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[\s=]/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error("Invalid Base32 secret");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function totpForStep(secret: string, step: number): string {
  const key = decodeBase32(secret);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = createHmac("sha1", key).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const bin =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(bin % 1_000_000).padStart(6, "0");
}

function matchTotpStep(secret: string, code: string): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const nowStep = Math.floor(Date.now() / 1000 / TOTP_PERIOD_SEC);
  const candidate = Buffer.from(code, "utf8");
  for (const delta of [0, -1, 1]) {
    const step = nowStep + delta;
    const expected = Buffer.from(totpForStep(secret, step), "utf8");
    if (expected.length === candidate.length && timingSafeEqual(expected, candidate)) {
      return step;
    }
  }
  return null;
}

function buildOtpAuthUri(entry: string, secret: string): string {
  const account = entry.trim().toUpperCase();
  return `otpauth://totp/GatePass:${encodeURIComponent(account)}?secret=${secret}&issuer=GatePass`;
}

/** Format a Base32 secret into 4-character groups for easy manual entry. */
export function formatTotpSecret(secret: string): string {
  return secret.match(/.{1,4}/g)?.join(" ") ?? secret;
}

/** Issue or reuse a pending TOTP setup secret in Redis and generate a QR data URL. */
export async function startTotpSetup(
  entry: string
): Promise<{ qrDataUrl: string; secret: string; otpAuthUri: string }> {
  const redis = getRedis();
  const key = SETUP_PREFIX + normalizeEntry(entry);
  const existing = await redis.get<PendingTotpSetup>(key);

  let secret = existing?.secret;
  if (!secret) {
    secret = encodeBase32(randomBytes(20));
    await redis.set(key, { secret, attempts: 0 }, { ex: SETUP_TTL_SEC });
  } else {
    await redis.expire(key, SETUP_TTL_SEC);
  }

  const uri = buildOtpAuthUri(entry, secret);
  const qrDataUrl = await QRCode.toDataURL(uri, {
    width: 200,
    margin: 2,
    color: { dark: "#1d1d1f", light: "#ffffff" },
  });

  return { qrDataUrl, secret: formatTotpSecret(secret), otpAuthUri: uri };
}

/** Verify the first TOTP code during setup and return the raw Base32 secret to bind to the user. */
export async function completeTotpSetup(
  entry: string,
  code: string
): Promise<{ ok: true; secret: string } | { ok: false; error: string }> {
  if (!/^\d{6}$/.test(code)) {
    return { ok: false, error: "Enter the 6-digit code from your authenticator app." };
  }

  const redis = getRedis();
  const key = SETUP_PREFIX + normalizeEntry(entry);
  const pending = await redis.get<PendingTotpSetup>(key);

  if (!pending?.secret) {
    return { ok: false, error: "Authenticator setup expired. Go back and try again." };
  }

  const step = matchTotpStep(pending.secret, code);
  if (step !== null) {
    await redis.del(key);
    await redis.set(USED_STEP_PREFIX + normalizeEntry(entry), step, { ex: 90 });
    return { ok: true, secret: pending.secret };
  }

  const nextAttempts = (pending.attempts ?? 0) + 1;
  if (nextAttempts >= MAX_VERIFY_ATTEMPTS) {
    await redis.del(key);
    return { ok: false, error: "Too many incorrect codes. Go back to generate a new setup code." };
  }

  const ttl = await redis.ttl(key);
  await redis.set(
    key,
    { ...pending, attempts: nextAttempts },
    { ex: ttl > 0 ? ttl : SETUP_TTL_SEC }
  );
  return { ok: false, error: "That code didn't match. Check your authenticator app and try again." };
}

/** Verify a returning student's TOTP code with brute-force and replay protection. */
export async function verifyUserTotp(
  entry: string,
  secret: string,
  code: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!/^\d{6}$/.test(code)) {
    return { ok: false, error: "Enter the 6-digit code from your authenticator app." };
  }

  const redis = getRedis();
  const norm = normalizeEntry(entry);
  const failKey = FAIL_PREFIX + norm;
  const failures = (await redis.get<number>(failKey)) ?? 0;
  if (failures >= MAX_VERIFY_ATTEMPTS) {
    return { ok: false, error: "Too many incorrect codes. Wait 5 minutes and try again." };
  }

  const step = matchTotpStep(secret, code);
  if (step === null) {
    const count = await redis.incr(failKey);
    if (count === 1) await redis.expire(failKey, 5 * 60);
    return { ok: false, error: "That code is incorrect or has expired." };
  }

  const usedKey = USED_STEP_PREFIX + norm;
  const lastUsed = await redis.get<number>(usedKey);
  if (lastUsed !== null && step <= lastUsed) {
    return { ok: false, error: "That code was already used. Wait for the next 6-digit code." };
  }

  await redis.set(usedKey, step, { ex: 90 });
  await redis.del(failKey);
  return { ok: true };
}
