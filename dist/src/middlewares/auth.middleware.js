"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.authenticate = authenticate;
exports.requireRoles = requireRoles;
exports.requireEmailVerified = requireEmailVerified;
const client_1 = require("@prisma/client");
const prisma_1 = require("../config/prisma");
const ApiError_1 = require("../utils/ApiError");
const jwt_1 = require("../utils/jwt");
const tokenBlacklist_1 = require("../utils/tokenBlacklist");
async function authenticate(req, res, next) {
    const authorization = req.headers.authorization;
    if (!authorization?.startsWith("Bearer ")) {
        return next(ApiError_1.ApiError.unauthorized("Missing or invalid authorization header"));
    }
    try {
        const token = authorization.replace("Bearer ", "").trim();
        const payload = (0, jwt_1.verifyAuthToken)(token);
        // Driver tokens are signed with this same JWT_SECRET (see utils/driverJwt.ts) but carry a
        // `driverId`/`type: "driver"` payload instead of `userId` — reject explicitly rather than
        // relying on Prisma's implicit rejection of an `undefined` unique-where value, so a driver
        // token can never be mistaken for a user token even if that incidental behavior changes.
        if (!payload || typeof payload.userId !== "string" || !payload.userId) {
            throw ApiError_1.ApiError.unauthorized("Invalid or expired token");
        }
        // `jti` only exists on tokens minted after the logout fix (see utils/jwt.ts) — a token
        // minted before that deploy has no jti to check and simply can't be revoked early, same as
        // its pre-fix behavior. Nothing to do for those; they just fall through to expiry as before.
        if (payload.jti && (await (0, tokenBlacklist_1.isTokenBlacklisted)(payload.jti))) {
            throw ApiError_1.ApiError.unauthorized("Session has been logged out");
        }
        const user = await prisma_1.prisma.user.findUnique({
            where: { id: payload.userId },
            select: {
                id: true,
                isActive: true,
                platformRole: true,
                preferredLanguage: true,
                passwordChangedAt: true,
            },
        });
        if (!user || !user.isActive) {
            throw ApiError_1.ApiError.unauthorized("User is inactive or does not exist");
        }
        if ((0, jwt_1.isOlderThanPassword)(payload, user.passwordChangedAt)) {
            throw ApiError_1.ApiError.unauthorized("Your password was changed. Please log in again.");
        }
        req.auth = {
            userId: payload.userId,
            activeOrganizationId: payload.activeOrganizationId,
            role: user.platformRole === client_1.UserRole.SUPER_ADMIN ? client_1.UserRole.SUPER_ADMIN : payload.role,
            userPreferredLanguage: user.preferredLanguage,
            activeOrganizationDefaultLanguage: null,
            tokenJti: payload.jti ?? "",
            tokenExpiresAt: payload.exp ?? 0,
        };
        // Always sent, empty when there is nothing to renew: on a 304 the phone or browser keeps the
        // cached answer's headers, and a renewed login cached there can belong to the previous account.
        res.setHeader(jwt_1.RENEWED_TOKEN_HEADER, "");
        if (!req.path.endsWith("/logout") && (0, jwt_1.shouldRenewAuthToken)(payload, user.passwordChangedAt)) {
            res.setHeader("Cache-Control", "no-store");
            res.setHeader(jwt_1.RENEWED_TOKEN_HEADER, (0, jwt_1.signAuthToken)({
                userId: payload.userId,
                activeOrganizationId: payload.activeOrganizationId,
                role: payload.role,
            }));
        }
        next();
    }
    catch (error) {
        next(error instanceof ApiError_1.ApiError ? error : ApiError_1.ApiError.unauthorized("Invalid or expired token"));
    }
}
function requireRoles(...roles) {
    return (req, _res, next) => {
        if (!req.auth) {
            return next(ApiError_1.ApiError.unauthorized());
        }
        if (!roles.includes(req.auth.role)) {
            return next(ApiError_1.ApiError.forbidden("You do not have access to this resource"));
        }
        next();
    };
}
/**
 * Gates a "key action" behind email verification (see auth.service.ts login()/sendEmailVerificationOtp).
 * SUPER_ADMIN is always exempt (bootstrap account, never goes through OTP). Apply to specific
 * sensitive write routes rather than globally — most invited users are already verified by the
 * time they can log in at all (see completeCredentialFlow), so this mainly targets self-registered
 * org owners who skipped OTP verification.
 */
async function requireEmailVerified(req, _res, next) {
    if (!req.auth) {
        return next(ApiError_1.ApiError.unauthorized());
    }
    if (req.auth.role === client_1.UserRole.SUPER_ADMIN) {
        return next();
    }
    const user = await prisma_1.prisma.user.findUnique({
        where: { id: req.auth.userId },
        select: { emailVerified: true },
    });
    if (!user?.emailVerified) {
        return next(ApiError_1.ApiError.forbidden("Please verify your email before performing this action"));
    }
    next();
}
