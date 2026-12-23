"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.driverAssignmentKey = void 0;
/** One driver's turn on an order: a later assignment, even of the same driver, has another key. */
const driverAssignmentKey = (assignedAt) => assignedAt?.getTime().toString() ?? "unrecorded";
exports.driverAssignmentKey = driverAssignmentKey;
