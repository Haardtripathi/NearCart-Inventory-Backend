"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.RENEWED_TOKEN_HEADER = void 0;
exports.shouldRenewAuthToken = shouldRenewAuthToken;
exports.isOlderThanPassword = isOlderThanPassword;
exports.signAuthToken = signAuthToken;
exports.verifyAuthToken = verifyAuthToken;
const node_crypto_1 = require("node:crypto");
const jsonwebtoken_1 = __importDefault(require("jsonwebtoken"));
const env_1 = require("../config/env");
// A login is renewed during normal use once it is this old, so only a shop that stays away for the
// whole JWT_EXPIRES_IN window is signed out (it used to happen every 7 days even with daily use).
const RENEW_AFTER_SECONDS = 24 * 60 * 60;
exports.RENEWED_TOKEN_HEADER = "x-renewed-token";
/** A login from before the last password change is never renewed: it ends at its own expiry. */
function shouldRenewAuthToken(token, passwordChangedAt, now = Date.now()) {
    if (!token.jti || !token.iat || now / 1000 - token.iat < RENEW_AFTER_SECONDS)
        return false;
    return !passwordChangedAt || token.iat >= Math.floor(passwordChangedAt.getTime() / 1000);
}
/** Requests already on their way when the password changed still count for this long. */
const PASSWORD_CHANGE_GRACE_SECONDS = 60;
/** A login from before the last password change ends with it, on every device. */
function isOlderThanPassword(token, passwordChangedAt, now = Date.now()) {
    if (!passwordChangedAt || !token.iat)
        return false;
    const changedAt = Math.floor(passwordChangedAt.getTime() / 1000);
    return token.iat < changedAt && now / 1000 - changedAt > PASSWORD_CHANGE_GRACE_SECONDS;
}
function signAuthToken(payload) {
    return jsonwebtoken_1.default.sign({ ...payload, jti: (0, node_crypto_1.randomUUID)() }, env_1.env.JWT_SECRET, {
        expiresIn: env_1.env.JWT_EXPIRES_IN,
    });
}
function verifyAuthToken(token) {
    return jsonwebtoken_1.default.verify(token, env_1.env.JWT_SECRET);
}
