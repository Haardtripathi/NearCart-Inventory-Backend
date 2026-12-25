import type { Request, RequestHandler } from "express";
import rateLimit, { type Options } from "express-rate-limit";
import { RedisStore } from "rate-limit-redis";

import { getRedisClient } from "../config/redis";
import { env } from "../config/env";
import type { DecodedAuthToken } from "../utils/jwt";
import { verifyAuthToken } from "../utils/jwt";
import { hasValidInternalServiceToken } from "./internalService.middleware";

const WINDOW_MS = 15 * 60 * 1000;
const redis = getRedisClient();
const passThroughRateLimiter: RequestHandler = (_req, _res, next) => {
  next();
};

/** `name` keeps the counters of two limiters apart. */
function buildRateLimiter(name: string, options: Partial<Options>): RequestHandler {
  return rateLimit({
    windowMs: WINDOW_MS,
    standardHeaders: true,
    legacyHeaders: false,
    ...options,
    ...(redis
      ? {
          store: new RedisStore({
            prefix: `rl:${name}:`,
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
}

/** The signed-in member or driver, read from the token alone. */
function personOf(req: Request): string | null {
  const [scheme, token] = (req.headers.authorization ?? "").split(" ");
  if (scheme !== "Bearer" || !token) return null;
  try {
    // Drivers' tokens carry the same signature (utils/driverJwt.ts).
    const payload = verifyAuthToken(token) as Partial<DecodedAuthToken> & { driverId?: string };
    return payload.userId ?? payload.driverId ?? null;
  } catch {
    return null;
  }
}

const PER_PERSON = 3000;
export const PER_NETWORK = 600;

export const rateLimitKey = (req: Request) => {
  const person = personOf(req);
  return person ? `person:${person}` : `network:${req.ip}`;
};
export const rateLimitMax = (req: Request) => (personOf(req) ? PER_PERSON : PER_NETWORK);

/**
 * Counted per signed-in person. By internet address, all phones of one mobile network would share
 * one budget, and a driver's app alone asks for its orders and trip every 15 seconds.
 */
export const apiRateLimiter =
  env.NODE_ENV === "development"
    ? passThroughRateLimiter
    : buildRateLimiter("api", {
        max: rateLimitMax,
        keyGenerator: rateLimitKey,
        // Service-to-service bridge traffic from NearCart (one server IP) is authenticated by the
        // shared secret and must not share the budget meant for people — see
        // hasValidInternalServiceToken.
        skip: (req) => hasValidInternalServiceToken(req),
      });

/** Address lookups cost Google Maps quota, and signing up needs them before there is an account. */
export const locationRateLimiter = env.NODE_ENV === "development" ? passThroughRateLimiter : buildRateLimiter("location", { max: 300 });

/** Wrong passwords for one account from one network. A correct one costs nothing. */
export const loginRateLimiter = buildRateLimiter("login", {
  max: 10,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `${req.ip}|${String(req.body?.email ?? req.body?.phone ?? "").trim().toLowerCase().slice(0, 200)}`,
  message: { success: false, message: "Too many wrong tries. Please wait 15 minutes, or tap \"Forgot password?\"." },
});
