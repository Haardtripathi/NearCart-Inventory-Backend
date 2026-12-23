"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.idleDriverPhotoCleanup = void 0;
// An interrupted cleanup can be retried after its short storage-operation lease.
const idleDriverPhotoCleanup = (now) => ({
    OR: [
        { driverPhotoCleanupAt: null },
        { driverPhotoCleanupAt: { lte: new Date(now.getTime() - 15 * 60_000) } },
    ],
});
exports.idleDriverPhotoCleanup = idleDriverPhotoCleanup;
