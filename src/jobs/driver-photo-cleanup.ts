import { Prisma } from "@prisma/client";
import { schedule } from "node-cron";

import { env } from "../config/env";
import { prisma } from "../config/prisma";
import { deleteCloudinaryImage } from "../modules/uploads/uploads.service";

const BATCH = 200;
let inFlight = false;

/**
 * Deletes pickup and delivery photos older than DRIVER_PHOTO_RETENTION_DAYS (owner's decision
 * 2026-12-19: 90 days). A photo that can't be deleted keeps its URL and is tried again on the next run.
 */
export async function deleteOldDriverPhotos(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - env.DRIVER_PHOTO_RETENTION_DAYS * 24 * 60 * 60_000);
  let deleted = 0;

  for (const [urlField, atField, allField] of [
    ["pickupPhotoUrl", "pickupPhotoAt", "pickupPhotoUrls"],
    ["deliveryProofPhotoUrl", "deliveryProofPhotoAt", "deliveryProofPhotoUrls"],
  ] as const) {
    const orders = await prisma.salesOrder.findMany({
      where: { [urlField]: { not: null }, [atField]: { lt: cutoff } },
      select: { id: true, pickupPhotoUrl: true, deliveryProofPhotoUrl: true, pickupPhotoUrls: true, deliveryProofPhotoUrls: true },
      orderBy: { [atField]: "asc" },
      take: BATCH,
    });
    for (const order of orders) {
      try {
        const all = order[allField];
        const urls = Array.isArray(all) && all.length > 0 ? (all as string[]) : [order[urlField]!];
        // Deleting one that is already gone counts as done, so a later run can start over.
        const results = await Promise.all(urls.map((url) => deleteCloudinaryImage(url)));
        if (!results.every(Boolean)) continue;
        await prisma.salesOrder.update({
          where: { id: order.id },
          data: { [urlField]: null, [allField]: Prisma.DbNull },
        });
        deleted += urls.length;
      } catch (error) {
        console.warn(`[driver-photo-cleanup] Could not delete a photo of order ${order.id}`, error);
      }
    }
  }

  return deleted;
}

export function registerDriverPhotoCleanup(): void {
  schedule("30 * * * *", () => {
    if (inFlight) return;
    inFlight = true;
    deleteOldDriverPhotos()
      .then((count) => count > 0 && console.log(`[driver-photo-cleanup] Deleted ${count} old photos`))
      .catch((error) => console.warn("[driver-photo-cleanup] Unexpected error", error))
      .finally(() => {
        inFlight = false;
      });
  });
}
