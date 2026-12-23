"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.CAP_ACCEPT = exports.DRIVER_CLIENT_CAPS_HEADER = void 0;
exports.parseDriverClientCaps = parseDriverClientCaps;
exports.rememberDriverClientCaps = rememberDriverClientCaps;
exports.driverSupportsAccept = driverSupportsAccept;
exports.trackDriverClientCaps = trackDriverClientCaps;
exports.markMissedOffersReset = markMissedOffersReset;
exports.getMissedOffersResetAt = getMissedOffersResetAt;
exports.__resetDriverClientCapsMemory = __resetDriverClientCapsMemory;
const redis_1 = require("../../config/redis");
/**
 * Small per-driver facts the server has to remember for a while without a schema change: which
 * features the driver's app supports (sent as `X-Driver-Client-Caps`), and when their missed-offer
 * count was last reset. Kept in process memory (enough for the single-instance deployment and for
 * tests) and mirrored to Redis when it is configured, so a restart or a second instance still
 * knows. Every read degrades to "not known" — for capabilities that means the old, more lenient
 * behaviour, never the stricter one.
 */
const memory = new Map();
// Don't rewrite the same Redis key on every request: once per this interval per key is plenty.
const REDIS_REFRESH_MS = 10 * 60_000;
const lastRedisWrite = new Map();
function pruneMemory(now) {
    if (memory.size < 5_000)
        return;
    for (const [key, entry] of memory) {
        if (entry.expiresAt <= now)
            memory.delete(key);
    }
}
async function putValue(key, value, ttlSeconds, { force = false } = {}) {
    const now = Date.now();
    const previous = memory.get(key);
    memory.set(key, { value, expiresAt: now + ttlSeconds * 1000 });
    pruneMemory(now);
    const redis = (0, redis_1.getRedisClient)();
    if (!redis)
        return;
    const lastWrite = lastRedisWrite.get(key) ?? 0;
    if (!force && previous?.value === value && now - lastWrite < REDIS_REFRESH_MS)
        return;
    lastRedisWrite.set(key, now);
    try {
        await redis.set(key, value, "EX", ttlSeconds);
    }
    catch {
        // Redis is optional here; memory still has it.
    }
}
async function getValue(key) {
    const now = Date.now();
    const entry = memory.get(key);
    if (entry && entry.expiresAt > now)
        return entry.value;
    if (entry)
        memory.delete(key);
    const redis = (0, redis_1.getRedisClient)();
    if (!redis)
        return null;
    try {
        const value = await redis.get(key);
        if (value != null) {
            // Cache briefly; Redis stays the source of truth for the remaining TTL.
            memory.set(key, { value, expiresAt: now + REDIS_REFRESH_MS });
        }
        return value;
    }
    catch {
        return null;
    }
}
// ───────────────────────────── client capabilities ─────────────────────────────
exports.DRIVER_CLIENT_CAPS_HEADER = "x-driver-client-caps";
/** The app calls POST /driver/orders/:id/accept when the driver takes an offer. */
exports.CAP_ACCEPT = "accept";
// Long enough to cover a shift with the app in the background; refreshed by every request the app
// makes (order polling, location reports — including the background location task).
const CAPS_TTL_SECONDS = 6 * 60 * 60;
const capKey = (driverId, cap) => `driver-caps:${cap}:${driverId}`;
function parseDriverClientCaps(header) {
    const raw = Array.isArray(header) ? header.join(",") : typeof header === "string" ? header : "";
    return raw
        .split(",")
        .map((part) => part.trim().toLowerCase())
        .filter((part) => /^[a-z0-9-]{1,32}$/.test(part))
        .slice(0, 10);
}
async function rememberDriverClientCaps(driverId, caps) {
    for (const cap of caps) {
        if (cap !== exports.CAP_ACCEPT)
            continue; // only remember what the server acts on
        await putValue(capKey(driverId, cap), "1", CAPS_TTL_SECONDS);
    }
}
async function driverSupportsAccept(driverId) {
    return (await getValue(capKey(driverId, exports.CAP_ACCEPT))) === "1";
}
/** Express middleware, mounted after authenticateDriver. Never blocks or fails the request. */
function trackDriverClientCaps(req, _res, next) {
    const driverId = req.driverAuth?.driverId;
    const caps = parseDriverClientCaps(req.headers[exports.DRIVER_CLIENT_CAPS_HEADER]);
    if (driverId && caps.length > 0) {
        void rememberDriverClientCaps(driverId, caps).catch(() => undefined);
    }
    next();
}
// ───────────────────────────── missed-offer counter reset ─────────────────────────────
const missedResetKey = (driverId) => `driver-missed-offers-reset:${driverId}`;
/** After a driver is switched offline for missed offers, older misses stop counting. */
async function markMissedOffersReset(driverId, at, ttlSeconds) {
    await putValue(missedResetKey(driverId), String(at.getTime()), Math.max(60, Math.ceil(ttlSeconds)), { force: true });
}
async function getMissedOffersResetAt(driverId) {
    const value = await getValue(missedResetKey(driverId));
    const ms = value != null ? Number(value) : NaN;
    return Number.isFinite(ms) ? new Date(ms) : null;
}
/** Tests only. */
function __resetDriverClientCapsMemory() {
    memory.clear();
    lastRedisWrite.clear();
}
