import { createHash, randomBytes, randomInt, timingSafeEqual } from "crypto";
import { getRedis } from "./redis";

const OTP_PREFIX = "gatepass:otp:";
const OTP_TTL_SEC = 10 * 60; // 10 minutes
const MAX_VERIFY_ATTEMPTS = 5;

interface StoredOtp {
  hash: string;
  salt: string;
  attempts: number;
}

function otpKey(entry: string): string {
  return OTP_PREFIX + entry.trim().toLowerCase();
}

function hashOtp(email: string, otp: string, salt: string): string {
  return createHash("sha256")
    .update(`${email.trim().toLowerCase()}:${otp}:${salt}`)
    .digest("hex");
}

function safeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/** Generate a 6-digit OTP, store its salted hash in Redis for 10 minutes, and return the plaintext code for emailing. */
export async function issueOtp(entry: string, email: string): Promise<string> {
  const otp = randomInt(100000, 1000000).toString();
  const salt = randomBytes(16).toString("hex");
  const payload: StoredOtp = {
    hash: hashOtp(email, otp, salt),
    salt,
    attempts: 0,
  };

  const redis = getRedis();
  await redis.set(otpKey(entry), payload, { ex: OTP_TTL_SEC });
  return otp;
}

/** Remove any pending OTP (e.g. if sending the email fails). */
export async function clearOtp(entry: string): Promise<void> {
  const redis = getRedis();
  await redis.del(otpKey(entry));
}

/** Verify a 6-digit OTP against Redis with attempt limiting and single-use consumption. */
export async function verifyOtp(
  entry: string,
  email: string,
  otp: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!/^\d{6}$/.test(otp)) {
    return { ok: false, error: "Enter the 6-digit verification code." };
  }

  const redis = getRedis();
  const key = otpKey(entry);
  const stored = await redis.get<StoredOtp>(key);

  if (!stored || !stored.hash || !stored.salt) {
    return { ok: false, error: "That code is incorrect or has expired." };
  }

  const candidateHash = hashOtp(email, otp, stored.salt);
  if (safeEqualHex(candidateHash, stored.hash)) {
    await redis.del(key);
    return { ok: true };
  }

  const nextAttempts = (stored.attempts ?? 0) + 1;
  if (nextAttempts >= MAX_VERIFY_ATTEMPTS) {
    await redis.del(key);
    return {
      ok: false,
      error: "Too many incorrect attempts. Request a new code.",
    };
  }

  // Preserve the remaining TTL when recording a failed verification attempt.
  const ttl = await redis.ttl(key);
  await redis.set(
    key,
    { ...stored, attempts: nextAttempts },
    { ex: ttl > 0 ? ttl : OTP_TTL_SEC }
  );

  return { ok: false, error: "That code is incorrect or has expired." };
}
