"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.loginRateLimiter = exports.locationRateLimiter = exports.apiRateLimiter = exports.rateLimitMax = exports.rateLimitKey = exports.PER_NETWORK = void 0;
const express_rate_limit_1 = __importDefault(require("express-rate-limit"));
const rate_limit_redis_1 = require("rate-limit-redis");
const redis_1 = require("../config/redis");
const env_1 = require("../config/env");
const jwt_1 = require("../utils/jwt");
const internalService_middleware_1 = require("./internalService.middleware");
const WINDOW_MS = 15 * 60 * 1000;
const redis = (0, redis_1.getRedisClient)();
const passThroughRateLimiter = (_req, _res, next) => {
    next();
};
/** `name` keeps the counters of two limiters apart. */
function buildRateLimiter(name, options) {
    return (0, express_rate_limit_1.default)({
        windowMs: WINDOW_MS,
        standardHeaders: true,
        legacyHeaders: false,
        ...options,
        ...(redis
            ? {
                store: new rate_limit_redis_1.RedisStore({
                    prefix: `rl:${name}:`,
                    sendCommand: async (...args) => {
                        const [command, ...rest] = args;
                        if (!command) {
                            return null;
                        }
                        return redis.call(command, ...rest);
                    },
                }),
            }
            : {}),
    });
}
/** The signed-in member or driver, read from the token alone. */
function personOf(req) {
    const [scheme, token] = (req.headers.authorization ?? "").split(" ");
    if (scheme !== "Bearer" || !token)
        return null;
    try {
        // Drivers' tokens carry the same signature (utils/driverJwt.ts).
        const payload = (0, jwt_1.verifyAuthToken)(token);
        return payload.userId ?? payload.driverId ?? null;
    }
    catch {
        return null;
    }
}
const PER_PERSON = 3000;
exports.PER_NETWORK = 600;
const rateLimitKey = (req) => {
    const person = personOf(req);
    return person ? `person:${person}` : `network:${req.ip}`;
};
exports.rateLimitKey = rateLimitKey;
const rateLimitMax = (req) => (personOf(req) ? PER_PERSON : exports.PER_NETWORK);
exports.rateLimitMax = rateLimitMax;
/**
 * Counted per signed-in person. By internet address, all phones of one mobile network would share
 * one budget, and a driver's app alone asks for its orders and trip every 15 seconds.
 */
exports.apiRateLimiter = env_1.env.NODE_ENV === "development"
    ? passThroughRateLimiter
    : buildRateLimiter("api", {
        max: exports.rateLimitMax,
        keyGenerator: exports.rateLimitKey,
        // Service-to-service bridge traffic from NearCart (one server IP) is authenticated by the
        // shared secret and must not share the budget meant for people — see
        // hasValidInternalServiceToken.
        skip: (req) => (0, internalService_middleware_1.hasValidInternalServiceToken)(req),
    });
/** Address lookups cost Google Maps quota, and signing up needs them before there is an account. */
exports.locationRateLimiter = env_1.env.NODE_ENV === "development" ? passThroughRateLimiter : buildRateLimiter("location", { max: 300 });
/** Wrong passwords for one account from one network. A correct one costs nothing. */
exports.loginRateLimiter = buildRateLimiter("login", {
    max: 10,
    skipSuccessfulRequests: true,
    keyGenerator: (req) => `${req.ip}|${String(req.body?.email ?? req.body?.phone ?? "").trim().toLowerCase().slice(0, 200)}`,
    message: { success: false, message: "Too many wrong tries. Please wait 15 minutes, or tap \"Forgot password?\"." },
});
