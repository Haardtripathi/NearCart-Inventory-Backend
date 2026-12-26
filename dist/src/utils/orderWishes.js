"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.changeToBring = changeToBring;
exports.parseOrderWishes = parseOrderWishes;
const partialFulfilment_1 = require("./partialFulfilment");
/** What a driver must give back when the customer pays `amount` in notes of `paysWith`. */
function changeToBring(amount, paysWith) {
    if (!paysWith || !(amount > 0))
        return null;
    const change = Math.ceil(amount / paysWith) * paysWith - amount;
    return change > 0 ? Math.round(change * 100) / 100 : null;
}
function parseOrderWishes(deliveryAddress) {
    const raw = (0, partialFulfilment_1.parseDeliveryAddressObject)(deliveryAddress)?.wishes;
    if (!raw || typeof raw !== "object")
        return null;
    const paysWith = typeof raw.paysWith === "number" && raw.paysWith > 0 ? raw.paysWith : null;
    const ifMissing = raw.ifMissing === "SEND_REST" ? "SEND_REST" : "ASK";
    return ifMissing === "ASK" && !paysWith ? null : { ifMissing, paysWith };
}
