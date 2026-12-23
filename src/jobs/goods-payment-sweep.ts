import { schedule } from "node-cron";

import { sweepGoodsPayments } from "../modules/goods-payments/goods-payments.service";

let inFlight = false;

/** Money between a driver and a shop that nobody answered for within a day goes to NearCart. */
export function registerGoodsPaymentSweep(): void {
  schedule("*/10 * * * *", () => {
    if (inFlight) return;
    inFlight = true;
    sweepGoodsPayments()
      .catch((error) => console.warn("[goods-payment-sweep] Unexpected error", error))
      .finally(() => {
        inFlight = false;
      });
  });
}
