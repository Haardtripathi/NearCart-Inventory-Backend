"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.apiRateLimiter = void 0;
const express_rate_limit_1 = __importDefault(require("express-rate-limit"));
const rate_limit_redis_1 = require("rate-limit-redis");
const redis_1 = require("../config/redis");
const env_1 = require("../config/env");
const internalService_middleware_1 = require("./internalService.middleware");
const redis = (0, redis_1.getRedisClient)();
const passThroughRateLimiter = (_req, _res, next) => {
    next();
};
exports.apiRateLimiter = env_1.env.NODE_ENV === "development"
    ? passThroughRateLimiter
    : (0, express_rate_limit_1.default)({
        windowMs: 15 * 60 * 1000,
        max: 300,
        // Service-to-service bridge traffic from NearCart (one server IP) is authenticated by the
        // shared secret and must not share the per-IP budget meant for people — see
        // hasValidInternalServiceToken.
        skip: (req) => (0, internalService_middleware_1.hasValidInternalServiceToken)(req),
        standardHeaders: true,
        legacyHeaders: false,
        ...(redis
            ? {
                store: new rate_limit_redis_1.RedisStore({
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
