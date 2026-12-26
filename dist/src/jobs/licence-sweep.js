"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerLicenceSweep = registerLicenceSweep;
const node_cron_1 = require("node-cron");
const licence_validity_service_1 = require("../modules/driver-verification/licence-validity.service");
/** Once an hour, a few minutes after the full hour. */
function registerLicenceSweep() {
    (0, node_cron_1.schedule)("7 * * * *", () => {
        (0, licence_validity_service_1.sweepLicences)()
            .then(({ reminded, wentOffline }) => reminded + wentOffline > 0 && console.log(`[licence-sweep] Reminded ${reminded}, switched ${wentOffline} offline`))
            .catch((error) => console.warn("[licence-sweep] Unexpected error", error));
    });
}
