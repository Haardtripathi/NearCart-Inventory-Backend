"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.COULD_NOT_DELIVER_REASONS = void 0;
/** Why a driver brings an order back. The text is stored on the order and shown to shop and customer. */
exports.COULD_NOT_DELIVER_REASONS = {
    CUSTOMER_UNREACHABLE: "Customer not reachable",
    WRONG_ADDRESS: "Address is wrong or can't be found",
    CUSTOMER_REFUSED: "Customer refused the order",
    VEHICLE_PROBLEM: "The delivery partner's vehicle broke down",
    OTHER: "Another problem at delivery",
};
