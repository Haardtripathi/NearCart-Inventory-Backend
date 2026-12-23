"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerOrderCaseSweep = registerOrderCaseSweep;
const node_cron_1 = require("node-cron");
const order_help_service_1 = require("../modules/order-help/order-help.service");
let inFlight = false;
/** Reports a shop didn't answer go to NearCart; answers without an objection are closed. */
function registerOrderCaseSweep() {
    (0, node_cron_1.schedule)("* * * * *", () => {
        if (inFlight)
            return;
        inFlight = true;
        (0, order_help_service_1.sweepOrderCases)()
            .catch((error) => console.warn("[order-case-sweep] Unexpected error", error))
            .finally(() => {
            inFlight = false;
        });
    });
}
