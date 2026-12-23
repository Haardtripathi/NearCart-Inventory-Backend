"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.createDriverRefreshSession = createDriverRefreshSession;
exports.rotateDriverRefreshSession = rotateDriverRefreshSession;
exports.revokeDriverRefreshSession = revokeDriverRefreshSession;
const node_crypto_1 = __importDefault(require("node:crypto"));
const prisma_1 = require("../config/prisma");
const env_1 = require("../config/env");
const ApiError_1 = require("../utils/ApiError");
/**
 * Mirrors NearCart/backend's RefreshToken design (rotate-on-use, hashed storage, soft-revoke) —
 * Driver previously had only a flat non-rotating JWT with no refresh mechanism at all, which
 * can't safely support a months-long session. Same hashing approach as utils/userActionTokens.ts
 * (sha256 of a high-entropy random value; these are opaque bearer tokens, not passwords, so a
 * fast deterministic hash is the right tool — bcrypt's deliberate slowness buys nothing here and
 * would make every refresh call noticeably slower).
 */
function hashToken(token) {
    return node_crypto_1.default.createHash("sha256").update(token).digest("hex");
}
function createRawToken() {
    return node_crypto_1.default.randomBytes(40).toString("hex");
}
/** Issues a brand-new rotating refresh session for a driver (called at login). */
async function createDriverRefreshSession(driverId) {
    const rawToken = createRawToken();
    const expiresAt = new Date(Date.now() + env_1.env.DRIVER_REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000);
    await prisma_1.prisma.driverRefreshToken.create({
        data: {
            driverId,
            tokenHash: hashToken(rawToken),
            expiresAt,
        },
    });
    return rawToken;
}
/** How long a rotated token may still be exchanged, while its replacement is unused. */
const REPLAY_WINDOW_MS = 10 * 60 * 1000;
/** The token that replaces `rawToken` on rotation: derived, so asking twice gives the same one. */
function createSuccessorToken(rawToken) {
    return node_crypto_1.default.createHmac("sha384", env_1.env.JWT_SECRET).update(`driver-refresh-successor:${rawToken}`).digest("hex");
}
/**
 * Exchanges a raw refresh token for a new one (rotation), returning the driverId to re-issue an
 * access token for and the new raw refresh token. Throws ApiError.unauthorized for any invalid,
 * expired or reused token.
 *
 * Repeatable on purpose: a driver whose reply got lost in a dead zone asks again with the old token
 * and is given the SAME replacement. Until 2026-12-17 that was a 401 and logged the driver out
 * mid-delivery. Only while the replacement is unused, and for REPLAY_WINDOW_MS. The unique
 * tokenHash means one token can never get two replacements, however many requests race.
 * Same design as NearCart's refreshSession.
 */
async function rotateDriverRefreshSession(rawToken) {
    const existing = await prisma_1.prisma.driverRefreshToken.findUnique({ where: { tokenHash: hashToken(rawToken) } });
    if (!existing || existing.expiresAt < new Date()) {
        throw ApiError_1.ApiError.unauthorized("Refresh token is invalid or has expired");
    }
    const refreshToken = createSuccessorToken(rawToken);
    const result = { driverId: existing.driverId, refreshToken };
    const successorIsUnused = async () => {
        const successor = await prisma_1.prisma.driverRefreshToken.findUnique({ where: { tokenHash: hashToken(refreshToken) } });
        return successor ? !successor.revokedAt : null;
    };
    if (existing.revokedAt) {
        if (Date.now() - existing.revokedAt.getTime() > REPLAY_WINDOW_MS || !(await successorIsUnused())) {
            throw ApiError_1.ApiError.unauthorized("Refresh token is invalid or has expired");
        }
        return result;
    }
    try {
        await prisma_1.prisma.$transaction([
            prisma_1.prisma.driverRefreshToken.update({ where: { id: existing.id }, data: { revokedAt: new Date() } }),
            prisma_1.prisma.driverRefreshToken.create({
                data: {
                    driverId: existing.driverId,
                    tokenHash: hashToken(refreshToken),
                    expiresAt: new Date(Date.now() + env_1.env.DRIVER_REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000),
                },
            }),
        ]);
    }
    catch (error) {
        // Lost a race against the same token; the winner may need a moment to commit.
        for (let attempt = 0; attempt < 5; attempt += 1) {
            const unused = await successorIsUnused();
            if (unused)
                return result;
            if (unused === false)
                throw ApiError_1.ApiError.unauthorized("Refresh token is invalid or has expired");
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw error;
    }
    return result;
}
/** Revokes a single refresh token (logout). No-ops silently on an already-invalid token. */
/** Returns the session's driver id when this call actually revoked a live session, else null. */
async function revokeDriverRefreshSession(rawToken) {
    const tokenHash = hashToken(rawToken);
    const session = await prisma_1.prisma.driverRefreshToken.findUnique({
        where: { tokenHash },
        select: { driverId: true, revokedAt: true },
    });
    if (!session || session.revokedAt) {
        return null;
    }
    const { count } = await prisma_1.prisma.driverRefreshToken.updateMany({
        where: { tokenHash, revokedAt: null },
        data: { revokedAt: new Date() },
    });
    return count > 0 ? session.driverId : null;
}
