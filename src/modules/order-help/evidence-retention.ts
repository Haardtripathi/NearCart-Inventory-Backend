// An interrupted cleanup can be retried after its short storage-operation lease.
export const idleDriverPhotoCleanup = (now: Date) => ({
  OR: [
    { driverPhotoCleanupAt: null },
    { driverPhotoCleanupAt: { lte: new Date(now.getTime() - 15 * 60_000) } },
  ],
});
