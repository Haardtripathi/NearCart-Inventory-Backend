import { randomUUID } from "node:crypto";

import jwt from "jsonwebtoken";

import { env } from "../config/env";
import type { JwtAuthPayload } from "../types/auth";

// `jti` + `exp` (the latter added automatically by jwt.sign via `expiresIn`) are what make a real
// logout possible — see utils/tokenBlacklist.ts. Every token minted after this change carries a
// unique jti; tokens minted before it won't (verifyAuthToken tolerates that, see auth.middleware.ts).
export interface DecodedAuthToken extends JwtAuthPayload {
  jti: string;
  exp: number;
  iat: number;
}

// A login is renewed during normal use once it is this old, so only a shop that stays away for the
// whole JWT_EXPIRES_IN window is signed out (it used to happen every 7 days even with daily use).
const RENEW_AFTER_SECONDS = 24 * 60 * 60;

export const RENEWED_TOKEN_HEADER = "x-renewed-token";

/** A login from before the last password change is never renewed: it ends at its own expiry. */
export function shouldRenewAuthToken(
  token: Pick<DecodedAuthToken, "jti" | "iat">,
  passwordChangedAt: Date | null,
  now = Date.now(),
) {
  if (!token.jti || !token.iat || now / 1000 - token.iat < RENEW_AFTER_SECONDS) return false;
  return !passwordChangedAt || token.iat >= Math.floor(passwordChangedAt.getTime() / 1000);
}

/** Requests already on their way when the password changed still count for this long. */
const PASSWORD_CHANGE_GRACE_SECONDS = 60;

/** A login from before the last password change ends with it, on every device. */
export function isOlderThanPassword(token: Pick<DecodedAuthToken, "iat">, passwordChangedAt: Date | null, now = Date.now()) {
  if (!passwordChangedAt || !token.iat) return false;
  const changedAt = Math.floor(passwordChangedAt.getTime() / 1000);
  return token.iat < changedAt && now / 1000 - changedAt > PASSWORD_CHANGE_GRACE_SECONDS;
}

export function signAuthToken(payload: JwtAuthPayload) {
  return jwt.sign({ ...payload, jti: randomUUID() }, env.JWT_SECRET, {
    expiresIn: env.JWT_EXPIRES_IN as jwt.SignOptions["expiresIn"],
  });
}

export function verifyAuthToken(token: string) {
  return jwt.verify(token, env.JWT_SECRET) as DecodedAuthToken;
}
