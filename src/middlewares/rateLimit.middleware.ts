import type { RequestHandler } from "express";
import rateLimit from "express-rate-limit";
import { RedisStore } from "rate-limit-redis";

import { getRedisClient } from "../config/redis";
import { env } from "../config/env";
import { hasValidInternalServiceToken } from "./internalService.middleware";

const redis = getRedisClient();
const passThroughRateLimiter: RequestHandler = (_req, _res, next) => {
  next();
};

export const apiRateLimiter =
  env.NODE_ENV === "development"
    ? passThroughRateLimiter
    : rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 300,
        // Service-to-service bridge traffic from NearCart (one server IP) is authenticated by the
        // shared secret and must not share the per-IP budget meant for people — see
        // hasValidInternalServiceToken.
        skip: (req) => hasValidInternalServiceToken(req),
        standardHeaders: true,
        legacyHeaders: false,
        ...(redis
          ? {
              store: new RedisStore({
                sendCommand: async (...args: string[]) => {
                  const [command, ...rest] = args;

                  if (!command) {
                    return null as unknown as number;
                  }

                  return redis.call(command, ...rest) as Promise<number>;
                },
              }),
            }
          : {}),
      });
