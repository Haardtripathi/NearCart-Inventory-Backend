"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.PICKUP_PROBLEMS = exports.DELAY_REASONS = void 0;
exports.parseDelay = parseDelay;
exports.parsePickupProblem = parsePickupProblem;
exports.unreachableFrom = unreachableFrom;
exports.distanceToDropM = distanceToDropM;
exports.formatClock = formatClock;
const env_1 = require("../config/env");
const dispatch_planner_1 = require("../modules/dispatch/dispatch.planner");
/** What a driver reports between the shop and the customer, as stored on SalesOrder. */
exports.DELAY_REASONS = {
    TRAFFIC: "heavy traffic",
    RAIN: "rain",
    VEHICLE: "a vehicle problem",
    SHOP: "a long wait at a shop",
    OTHER: "a delay on the way",
    /** Said by the shop, before a driver has it: "I need more time to pack". */
    PACKING: "more time to pack",
};
exports.PICKUP_PROBLEMS = ["NOT_READY", "CLOSED"];
function asRecord(value) {
    if (typeof value === "string") {
        try {
            value = JSON.parse(value);
        }
        catch {
            return null;
        }
    }
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function asDate(value) {
    const date = typeof value === "string" ? new Date(value) : null;
    return date && !Number.isNaN(date.getTime()) ? date : null;
}
function parseDelay(value) {
    const row = asRecord(value);
    const at = asDate(row?.at);
    const until = asDate(row?.until);
    if (!row || !at || !until || typeof row.minutes !== "number")
        return null;
    const reason = typeof row.reason === "string" && row.reason in exports.DELAY_REASONS ? row.reason : "OTHER";
    return { reason, minutes: row.minutes, at, until, ...(typeof row.times === "number" ? { times: row.times } : {}) };
}
function parsePickupProblem(value) {
    const row = asRecord(value);
    const at = asDate(row?.at);
    const reason = exports.PICKUP_PROBLEMS.find((known) => known === row?.reason);
    return at && reason ? { reason, at } : null;
}
/** From when "customer not reachable" is accepted, after the driver said "I'm at the door". */
function unreachableFrom(arrivedForDropAt) {
    return new Date(arrivedForDropAt.getTime() + env_1.env.DROP_WAIT_MINUTES * 60_000);
}
/** Metres between the driver's phone and the customer's pin; null when the order has no pin. */
function distanceToDropM(deliveryAddress, at) {
    const address = asRecord(deliveryAddress);
    const { latitude, longitude } = address ?? {};
    if (typeof latitude !== "number" || typeof longitude !== "number")
        return null;
    return Math.round((0, dispatch_planner_1.haversineKm)(at, { latitude, longitude }) * 1000);
}
/** "10:05 PM", in the shop's time. */
function formatClock(date) {
    return date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });
}
