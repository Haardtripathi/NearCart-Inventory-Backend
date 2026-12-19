import { schedule } from "node-cron";

import { sweepOrderCases } from "../modules/order-help/order-help.service";

let inFlight = false;

/** Reports a shop didn't answer go to NearCart; answers without an objection are closed. */
export function registerOrderCaseSweep(): void {
  schedule("* * * * *", () => {
    if (inFlight) return;
    inFlight = true;
    sweepOrderCases()
      .catch((error) => console.warn("[order-case-sweep] Unexpected error", error))
      .finally(() => {
        inFlight = false;
      });
  });
}
