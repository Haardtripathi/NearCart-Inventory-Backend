"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.deleteOldDriverPhotos = deleteOldDriverPhotos;
exports.deleteOldChatPhotos = deleteOldChatPhotos;
exports.registerDriverPhotoCleanup = registerDriverPhotoCleanup;
const client_1 = require("@prisma/client");
const node_cron_1 = require("node-cron");
const env_1 = require("../config/env");
const prisma_1 = require("../config/prisma");
const app_feedback_service_1 = require("../modules/app-feedback/app-feedback.service");
const uploads_service_1 = require("../modules/uploads/uploads.service");
const order_help_service_1 = require("../modules/order-help/order-help.service");
const evidence_retention_1 = require("../modules/order-help/evidence-retention");
const BATCH = 200;
let inFlight = false;
/**
 * Deletes pickup and delivery photos older than DRIVER_PHOTO_RETENTION_DAYS (owner's decision
 * 2026-12-19: 90 days). A photo that can't be deleted keeps its URL and is tried again on the next run.
 */
async function deleteOldDriverPhotos(now = new Date()) {
    const cutoff = new Date(now.getTime() - env_1.env.DRIVER_PHOTO_RETENTION_DAYS * 24 * 60 * 60_000);
    const caseCutoff = new Date(now.getTime() - order_help_service_1.CUSTOMER_REACT_MS);
    let deleted = 0;
    for (const [urlField, atField, allField] of [
        ["pickupPhotoUrl", "pickupPhotoAt", "pickupPhotoUrls"],
        ["deliveryProofPhotoUrl", "deliveryProofPhotoAt", "deliveryProofPhotoUrls"],
    ]) {
        const eligible = {
            [urlField]: { not: null },
            [atField]: { lt: cutoff },
            evidenceHoldReason: null,
            status: { in: ["DELIVERED", "RETURNED", "CANCELLED", "REJECTED"] },
            cases: { none: { OR: [{ status: { not: "CLOSED" } }, { closedAt: { gt: caseCutoff } }] } },
        };
        const orders = await prisma_1.prisma.salesOrder.findMany({
            where: { ...eligible, ...(0, evidence_retention_1.idleDriverPhotoCleanup)(new Date()) },
            select: { id: true, organizationId: true, pickupPhotoUrl: true, deliveryProofPhotoUrl: true, pickupPhotoUrls: true, deliveryProofPhotoUrls: true },
            orderBy: { [atField]: "asc" },
            take: BATCH,
        });
        for (const order of orders) {
            try {
                const claimAt = new Date();
                const claimed = await prisma_1.prisma.salesOrder.updateMany({
                    where: { ...eligible, ...(0, evidence_retention_1.idleDriverPhotoCleanup)(claimAt), id: order.id, [urlField]: order[urlField] },
                    data: { driverPhotoCleanupAt: claimAt },
                });
                if (!claimed.count)
                    continue;
                try {
                    const all = order[allField];
                    const urls = [...new Set([order[urlField], ...(Array.isArray(all) ? all.filter((url) => typeof url === "string") : [])])];
                    // Deleting one that is already gone counts as done, so a later run can start over.
                    const results = await Promise.all(urls.map((url) => (0, uploads_service_1.deleteCloudinaryImage)(url)));
                    if (!results.every(Boolean))
                        continue;
                    const removed = await prisma_1.prisma.$transaction(async (tx) => {
                        const result = await tx.salesOrder.updateMany({
                            where: { ...eligible, id: order.id, [urlField]: order[urlField], driverPhotoCleanupAt: claimAt },
                            data: { [urlField]: null, [allField]: client_1.Prisma.DbNull },
                        });
                        if (result.count === 0)
                            return false;
                        await tx.auditLog.create({
                            data: {
                                organizationId: order.organizationId,
                                entityId: order.id,
                                entityType: "DriverPhoto",
                                action: "DELETE",
                                meta: { purpose: urlField === "pickupPhotoUrl" ? "PICKUP" : "DELIVERY", count: urls.length },
                            },
                        });
                        return true;
                    });
                    if (removed)
                        deleted += urls.length;
                }
                finally {
                    await prisma_1.prisma.salesOrder.updateMany({
                        where: { id: order.id, driverPhotoCleanupAt: claimAt },
                        data: { driverPhotoCleanupAt: null },
                    });
                }
            }
            catch (error) {
                console.warn(`[driver-photo-cleanup] Could not delete a photo of order ${order.id}`, error);
            }
        }
    }
    return deleted;
}
/** Photos in order chats are kept as long as the driver's, and longer while someone still needs them. */
async function deleteOldChatPhotos(now = new Date()) {
    const photos = await prisma_1.prisma.orderChatMessage.findMany({
        where: {
            photoUrl: { not: null },
            createdAt: { lt: new Date(now.getTime() - env_1.env.DRIVER_PHOTO_RETENTION_DAYS * 24 * 60 * 60_000) },
            reports: { none: { reviewedAt: null } },
            chat: { salesOrder: {
                    evidenceHoldReason: null,
                    status: { in: ["DELIVERED", "RETURNED", "CANCELLED", "REJECTED"] },
                    cases: { none: { OR: [{ status: { not: "CLOSED" } }, { closedAt: { gt: new Date(now.getTime() - order_help_service_1.CUSTOMER_REACT_MS) } }] } },
                } },
        },
        select: { id: true, photoUrl: true },
        orderBy: { createdAt: "asc" },
        take: BATCH,
    });
    let deleted = 0;
    for (const { id, photoUrl } of photos) {
        try {
            if (!(await (0, uploads_service_1.deleteCloudinaryImage)(photoUrl)))
                continue;
            await prisma_1.prisma.orderChatMessage.update({ where: { id }, data: { photoUrl: null, body: "Photo (no longer kept)" } });
            deleted += 1;
        }
        catch (error) {
            console.warn(`[driver-photo-cleanup] Could not delete the photo of chat message ${id}`, error);
        }
    }
    return deleted;
}
function registerDriverPhotoCleanup() {
    (0, node_cron_1.schedule)("30 * * * *", () => {
        if (inFlight)
            return;
        inFlight = true;
        deleteOldDriverPhotos()
            .then(async (count) => count + (await deleteOldChatPhotos()))
            .then(async (count) => count + (await (0, app_feedback_service_1.deleteOldFeedbackPhotos)()))
            .then((count) => count > 0 && console.log(`[driver-photo-cleanup] Deleted ${count} old photos`))
            .catch((error) => console.warn("[driver-photo-cleanup] Unexpected error", error))
            .finally(() => {
            inFlight = false;
        });
    });
}
