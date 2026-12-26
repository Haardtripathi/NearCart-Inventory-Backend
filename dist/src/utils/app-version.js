"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.compareVersions = compareVersions;
exports.appUpdate = appUpdate;
/** -1, 0 or 1: "1.10.0" is newer than "1.9.4". */
function compareVersions(a, b) {
    const [left, right] = [a, b].map((version) => version.split(".").map((part) => Number.parseInt(part, 10) || 0));
    for (let index = 0; index < 3; index += 1) {
        const difference = (left?.[index] ?? 0) - (right?.[index] ?? 0);
        if (difference !== 0)
            return Math.sign(difference);
    }
    return 0;
}
/** What an app of this version is told: it must update, it may, or nothing. */
function appUpdate(version, { minVersion, latestVersion, url }) {
    const update = minVersion && compareVersions(version, minVersion) < 0
        ? "REQUIRED"
        : latestVersion && compareVersions(version, latestVersion) < 0 ? "AVAILABLE" : null;
    return { update, url };
}
