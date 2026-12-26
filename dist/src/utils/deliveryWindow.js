"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.indiaDay = void 0;
exports.nextPackCall = nextPackCall;
exports.isPackTime = isPackTime;
exports.collectableFrom = collectableFrom;
exports.driverCalledAt = driverCalledAt;
exports.shopNotToldYet = shopNotToldYet;
exports.windowText = windowText;
const env_1 = require("../config/env");
/** "Order for later": the hour the customer chose, and what has to happen when before it. */
const MINUTE = 60_000;
/** The shop is reminded to pack, and once more if the order still isn't ready. */
const PACK_CALLS_BEFORE_MS = [45 * MINUTE, 15 * MINUTE];
const TIME_ZONE = "Asia/Kolkata";
function nextPackCall(deliverFrom, now = Date.now()) {
    const at = PACK_CALLS_BEFORE_MS.map((before) => deliverFrom.getTime() - before).find((time) => time > now);
    return at === undefined ? null : new Date(at);
}
function isPackTime(deliverFrom, now = Date.now()) {
    return deliverFrom.getTime() - PACK_CALLS_BEFORE_MS[0] <= now;
}
/** From when a driver may collect a packed order: now, or shortly before the chosen hour. */
function collectableFrom(deliverFrom, now = Date.now()) {
    return new Date(Math.max(now, deliverFrom ? deliverFrom.getTime() - env_1.env.SCHEDULED_DRIVER_LEAD_MINUTES * MINUTE : 0));
}
/** For the shop's screens: when the driver of an order for later is called, while that is still ahead. */
function driverCalledAt(order) {
    if (!order.deliverFrom)
        return null;
    const now = Date.now();
    const at = order.readyAt ?? collectableFrom(order.deliverFrom, now);
    return at.getTime() > now ? at : null;
}
/** The order came in while the shop was closed, and the shop hasn't been told yet. */
function shopNotToldYet(order, now = Date.now()) {
    const { deliverFrom, shopCallAt } = order;
    return Boolean(deliverFrom && shopCallAt && shopCallAt.getTime() > now && !isPackTime(deliverFrom, shopCallAt.getTime()));
}
/** "2026-12-26" in India. */
const indiaDay = (time) => new Date(time).toLocaleDateString("en-CA", { timeZone: TIME_ZONE });
exports.indiaDay = indiaDay;
function hourText(date) {
    const [time, half] = date
        .toLocaleTimeString("en-US", { timeZone: TIME_ZONE, hour: "numeric", minute: "2-digit" })
        .split(/\s/);
    return [time.replace(":00", ""), half];
}
/** "today, 6–7 PM", "tomorrow, 11 AM–12 PM", "Mon 28 Dec, 8–9 AM". Null = as soon as possible. */
function windowText({ deliverFrom, deliverUntil }, now = Date.now()) {
    if (!deliverFrom || !deliverUntil)
        return null;
    const day = (0, exports.indiaDay)(deliverFrom.getTime());
    const name = day === (0, exports.indiaDay)(now)
        ? "today"
        : day === (0, exports.indiaDay)(now + 24 * 60 * MINUTE)
            ? "tomorrow"
            : deliverFrom.toLocaleDateString("en-GB", { timeZone: TIME_ZONE, weekday: "short", day: "numeric", month: "short" }).replace(",", "");
    const [from, fromHalf] = hourText(deliverFrom);
    const [until, untilHalf] = hourText(deliverUntil);
    return `${name}, ${from}${fromHalf === untilHalf ? "" : ` ${fromHalf}`}–${until} ${untilHalf}`;
}
