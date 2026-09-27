"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerDispatchTick = registerDispatchTick;
const env_1 = require("../config/env");
const dispatch_service_1 = require("../modules/dispatch/dispatch.service");
/**
 * Delivery-batching heartbeat (see modules/dispatch). Event triggers (mark-ready, decline,
 * delivered, driver online) cover most assignments; this tick is what releases orders held to be
 * combined once their hold ends, and what catches drivers who became free with nothing to trigger
 * a match (e.g. a location ping bringing a driver back into range). `runDispatch` is single-flight,
 * so a slow run is never doubled up.
 */
function registerDispatchTick() {
    const timer = setInterval(() => {
        void (0, dispatch_service_1.runDispatch)("tick").catch((error) => {
            console.warn("[dispatch-tick] Unexpected error", error);
        });
    }, env_1.env.DISPATCH_TICK_SECONDS * 1000);
    timer.unref();
}
