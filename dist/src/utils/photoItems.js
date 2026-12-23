"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.parsePhotoItems = parsePhotoItems;
exports.resumedShopDeadline = resumedShopDeadline;
exports.hasOpenPhotoItems = hasOpenPhotoItems;
exports.acceptedPhotoTotal = acceptedPhotoTotal;
function parsePhotoItems(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return null;
    }
    const candidate = value;
    if (!Array.isArray(candidate.lines) || candidate.lines.length === 0 || !candidate.state) {
        return null;
    }
    return candidate;
}
// A shop that priced with seconds to spare still needs time to tap Confirm.
const MIN_SHOP_RESUME_MS = 3 * 60_000;
/** The shop's deadline once its paused clock starts again. */
function resumedShopDeadline(shopTimeLeftMs, now = Date.now()) {
    return new Date(now + Math.max(shopTimeLeftMs, MIN_SHOP_RESUME_MS));
}
/** True while the shop or the customer still owes an answer — the order must not be confirmed. */
function hasOpenPhotoItems(value) {
    const photoItems = parsePhotoItems(value);
    return photoItems !== null && photoItems.state !== "ANSWERED";
}
/** What the accepted photo lines add to the goods total. */
function acceptedPhotoTotal(value) {
    return (parsePhotoItems(value)?.lines ?? [])
        .filter((line) => line.status === "ACCEPTED")
        .reduce((sum, line) => sum + (line.unitPrice ?? 0) * line.quantity, 0);
}
