"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerGoodsPaymentSweep = registerGoodsPaymentSweep;
const node_cron_1 = require("node-cron");
const goods_payments_service_1 = require("../modules/goods-payments/goods-payments.service");
let inFlight = false;
/** Money between a driver and a shop that nobody answered for within a day goes to NearCart. */
function registerGoodsPaymentSweep() {
    (0, node_cron_1.schedule)("*/10 * * * *", () => {
        if (inFlight)
            return;
        inFlight = true;
        (0, goods_payments_service_1.sweepGoodsPayments)()
            .catch((error) => console.warn("[goods-payment-sweep] Unexpected error", error))
            .finally(() => {
            inFlight = false;
        });
    });
}
