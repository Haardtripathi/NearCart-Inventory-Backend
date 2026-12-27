"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.licenceEndedMessage = exports.hasAllPapers = exports.isPedalCycle = exports.NO_PLATE = exports.dayText = exports.todayInIndia = void 0;
exports.isoDate = isoDate;
exports.licenceState = licenceState;
/** Until when a driving licence counts. The date is text: read from a photo, or typed by the driver. */
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const todayInIndia = (now = new Date()) => now.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
exports.todayInIndia = todayInIndia;
/** "2031-05-20", "20/05/2031", "20-5-2031" or "20 May 2031" as 2031-05-20; null when it is none of these. */
function isoDate(text) {
    const value = text?.trim().toLowerCase() ?? "";
    const iso = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(value);
    const dayFirst = /^(\d{1,2})[-/. ]+(\d{1,2}|[a-z]{3,9})[-/., ]+(\d{4})$/.exec(value);
    const [year, month, day] = iso ? [iso[1], iso[2], iso[3]] : dayFirst ? [dayFirst[3], dayFirst[2], dayFirst[1]] : ["", "", ""];
    const monthNumber = /^\d+$/.test(month) ? Number(month) : MONTHS.indexOf(month.slice(0, 3)) + 1;
    const date = new Date(Date.UTC(Number(year), monthNumber - 1, Number(day)));
    // 31 February and month 13 roll over to another day.
    if (!year || date.getUTCMonth() !== monthNumber - 1 || date.getUTCDate() !== Number(day))
        return null;
    return date.toISOString().slice(0, 10);
}
const dayText = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
exports.dayText = dayText;
/** What a bicycle has where other vehicles have a number. */
exports.NO_PLATE = "No number plate";
const isPedalCycle = (vehicleType) => /cycle/i.test(vehicleType) && !/motor/i.test(vehicleType);
exports.isPedalCycle = isPedalCycle;
/** Every photo this driver has to give is here. */
const hasAllPapers = (driver) => Boolean(driver.vehiclePhotoUrl && (driver.licensePhotoUrl || (0, exports.isPedalCycle)(driver.vehicleType)));
exports.hasAllPapers = hasAllPapers;
/** null: no date we can read (nobody is stopped for that), or a vehicle without a licence. */
function licenceState(driver, now = new Date()) {
    const endsOn = isoDate(driver.licenseExpiry);
    if (!endsOn || (0, exports.isPedalCycle)(driver.vehicleType))
        return null;
    const daysLeft = Math.round((Date.parse(endsOn) - Date.parse((0, exports.todayInIndia)(now))) / 86_400_000);
    // Valid up to and including the printed day.
    return { endsOn, daysLeft, ended: daysLeft < 0 };
}
const licenceEndedMessage = (endsOn) => `Your driving licence ended on ${(0, exports.dayText)(endsOn)}. Add a photo of the new one under Profile, Documents. Then you can go online again.`;
exports.licenceEndedMessage = licenceEndedMessage;
