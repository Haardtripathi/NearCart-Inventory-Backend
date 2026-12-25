import { schedule } from "node-cron";

import { sweepLicences } from "../modules/driver-verification/licence-validity.service";

/** Once an hour, a few minutes after the full hour. */
export function registerLicenceSweep(): void {
  schedule("7 * * * *", () => {
    sweepLicences()
      .then(({ reminded, wentOffline }) => reminded + wentOffline > 0 && console.log(`[licence-sweep] Reminded ${reminded}, switched ${wentOffline} offline`))
      .catch((error) => console.warn("[licence-sweep] Unexpected error", error));
  });
}
