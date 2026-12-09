import type { NextFunction, Request, Response } from "express";

import { getRedisClient } from "../../config/redis";

/**
 * Small per-driver facts the server has to remember for a while without a schema change: which
 * features the driver's app supports (sent as `X-Driver-Client-Caps`), and when their missed-offer
 * count was last reset. Kept in process memory (enough for the single-instance deployment and for
 * tests) and mirrored to Redis when it is configured, so a restart or a second instance still
 * knows. Every read degrades to "not known" — for capabilities that means the old, more lenient
 * behaviour, never the stricter one.
 */
const memory = new Map<string, { value: string; expiresAt: number }>();
// Don't rewrite the same Redis key on every request: once per this interval per key is plenty.
const REDIS_REFRESH_MS = 10 * 60_000;
const lastRedisWrite = new Map<string, number>();

function pruneMemory(now: number) {
  if (memory.size < 5_000) return;
  for (const [key, entry] of memory) {
    if (entry.expiresAt <= now) memory.delete(key);
  }
}

async function putValue(key: string, value: string, ttlSeconds: number, { force = false } = {}) {
  const now = Date.now();
  const previous = memory.get(key);
  memory.set(key, { value, expiresAt: now + ttlSeconds * 1000 });
  pruneMemory(now);

  const redis = getRedisClient();
  if (!redis) return;
  const lastWrite = lastRedisWrite.get(key) ?? 0;
  if (!force && previous?.value === value && now - lastWrite < REDIS_REFRESH_MS) return;
  lastRedisWrite.set(key, now);
  try {
    await redis.set(key, value, "EX", ttlSeconds);
  } catch {
    // Redis is optional here; memory still has it.
  }
}

async function getValue(key: string): Promise<string | null> {
  const now = Date.now();
  const entry = memory.get(key);
  if (entry && entry.expiresAt > now) return entry.value;
  if (entry) memory.delete(key);

  const redis = getRedisClient();
  if (!redis) return null;
  try {
    const value = await redis.get(key);
    if (value != null) {
      // Cache briefly; Redis stays the source of truth for the remaining TTL.
      memory.set(key, { value, expiresAt: now + REDIS_REFRESH_MS });
    }
    return value;
  } catch {
    return null;
  }
}

// ───────────────────────────── client capabilities ─────────────────────────────

export const DRIVER_CLIENT_CAPS_HEADER = "x-driver-client-caps";
/** The app calls POST /driver/orders/:id/accept when the driver takes an offer. */
export const CAP_ACCEPT = "accept";
// Long enough to cover a shift with the app in the background; refreshed by every request the app
// makes (order polling, location reports — including the background location task).
const CAPS_TTL_SECONDS = 6 * 60 * 60;

const capKey = (driverId: string, cap: string) => `driver-caps:${cap}:${driverId}`;

export function parseDriverClientCaps(header: unknown): string[] {
  const raw = Array.isArray(header) ? header.join(",") : typeof header === "string" ? header : "";
  return raw
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => /^[a-z0-9-]{1,32}$/.test(part))
    .slice(0, 10);
}

export async function rememberDriverClientCaps(driverId: string, caps: string[]): Promise<void> {
  for (const cap of caps) {
    if (cap !== CAP_ACCEPT) continue; // only remember what the server acts on
    await putValue(capKey(driverId, cap), "1", CAPS_TTL_SECONDS);
  }
}

export async function driverSupportsAccept(driverId: string): Promise<boolean> {
  return (await getValue(capKey(driverId, CAP_ACCEPT))) === "1";
}

/** Express middleware, mounted after authenticateDriver. Never blocks or fails the request. */
export function trackDriverClientCaps(req: Request, _res: Response, next: NextFunction) {
  const driverId = req.driverAuth?.driverId;
  const caps = parseDriverClientCaps(req.headers[DRIVER_CLIENT_CAPS_HEADER]);
  if (driverId && caps.length > 0) {
    void rememberDriverClientCaps(driverId, caps).catch(() => undefined);
  }
  next();
}

// ───────────────────────────── missed-offer counter reset ─────────────────────────────

const missedResetKey = (driverId: string) => `driver-missed-offers-reset:${driverId}`;

/** After a driver is switched offline for missed offers, older misses stop counting. */
export async function markMissedOffersReset(driverId: string, at: Date, ttlSeconds: number): Promise<void> {
  await putValue(missedResetKey(driverId), String(at.getTime()), Math.max(60, Math.ceil(ttlSeconds)), { force: true });
}

export async function getMissedOffersResetAt(driverId: string): Promise<Date | null> {
  const value = await getValue(missedResetKey(driverId));
  const ms = value != null ? Number(value) : NaN;
  return Number.isFinite(ms) ? new Date(ms) : null;
}

/** Tests only. */
export function __resetDriverClientCapsMemory() {
  memory.clear();
  lastRedisWrite.clear();
}
