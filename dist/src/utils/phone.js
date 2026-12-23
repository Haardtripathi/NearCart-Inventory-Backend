"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.INDIAN_MOBILE_MESSAGE = void 0;
exports.toAccountPhone = toAccountPhone;
exports.accountPhoneVariants = accountPhoneVariants;
// Same rules as NearCart/backend/src/utils/phone.ts: Indian mobiles, written any usual way.
exports.INDIAN_MOBILE_MESSAGE = "Enter a valid 10-digit mobile number";
function mobileDigits(value) {
    const digits = value
        .replace(/[\s\-().]/g, "")
        .replace(/^\+?91(?=\d{10}$)/, "")
        .replace(/^0(?=\d{10}$)/, "");
    return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}
/** How an account's phone is saved, so one number typed two ways is still one number. */
function toAccountPhone(value) {
    const digits = mobileDigits(value);
    return digits ? `+91${digits}` : null;
}
/** Every way an older row may hold this number, for login and "already taken" lookups. */
function accountPhoneVariants(value) {
    const digits = mobileDigits(value);
    return digits ? [`+91${digits}`, digits, `91${digits}`, `0${digits}`] : [value.trim()];
}
