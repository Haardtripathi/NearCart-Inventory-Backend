"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.isBeforePickup = void 0;
exports.parseTakenOff = parseTakenOff;
exports.takenOffView = takenOffView;
const client_1 = require("@prisma/client");
const partialFulfilment_1 = require("./partialFulfilment");
const BEFORE_PICKUP = [client_1.SalesOrderStatus.CONFIRMED, client_1.SalesOrderStatus.READY];
function parseTakenOff(deliveryAddress) {
    const raw = (0, partialFulfilment_1.parseDeliveryAddressObject)(deliveryAddress)?.takenOff;
    if (!raw || typeof raw !== "object" || typeof raw.at !== "string" || !Array.isArray(raw.items))
        return null;
    return {
        at: raw.at,
        items: raw.items,
        originalTotal: Number(raw.originalTotal) || 0,
        total: Number(raw.total) || 0,
        amountPayable: typeof raw.amountPayable === "number" ? raw.amountPayable : null,
        customerMayCancel: raw.customerMayCancel === true,
    };
}
const isBeforePickup = (order) => BEFORE_PICKUP.includes(order.status) && !order.pickedUpAt;
exports.isBeforePickup = isBeforePickup;
/** For every order view: whether the customer may cancel is true only while that is still possible. */
function takenOffView(order) {
    const info = parseTakenOff(order.deliveryAddress);
    return info && { ...info, customerMayCancel: info.customerMayCancel && (0, exports.isBeforePickup)(order) };
}
