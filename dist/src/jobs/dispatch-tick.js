"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerDispatchTick = registerDispatchTick;
const env_1 = require("../config/env");
const dispatch_service_1 = require("../modules/dispatch/dispatch.service");
const driver_orders_service_1 = require("../modules/driver-orders/driver-orders.service");
/**
 * Delivery-batching heartbeat (see modules/dispatch). Event triggers (mark-ready, decline,
 * delivered, driver online) cover most assignments; this tick is what releases orders held to be
 * combined once their hold ends, and what catches drivers who became free with nothing to trigger
 * a match (e.g. a location ping bringing a driver back into range). `runDispatch` is single-flight,
 * so a slow run is never doubled up.
 *
 * The same tick expires offers nobody accepted within DRIVER_OFFER_TIMEOUT_SECONDS (90 s by
 * default — the 2-minute watchdog cron is far too coarse for that; see expireUnacceptedOffers),
 * first, so the dispatch run right after can already hand those orders on.
 */
let offerExpiryInFlight = false;
function registerDispatchTick() {
    const timer = setInterval(() => {
        void (async () => {
            if (!offerExpiryInFlight) {
                offerExpiryInFlight = true;
                try {
                    await (0, driver_orders_service_1.expireUnacceptedOffers)();
                }
                catch (error) {
                    console.warn("[dispatch-tick] Offer expiry failed", error);
                }
                finally {
                    offerExpiryInFlight = false;
                }
            }
            await (0, dispatch_service_1.runDispatch)("tick");
        })().catch((error) => {
            console.warn("[dispatch-tick] Unexpected error", error);
        });
    }, env_1.env.DISPATCH_TICK_SECONDS * 1000);
    timer.unref();
}
