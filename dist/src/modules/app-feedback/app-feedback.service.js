"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.photoLinks = void 0;
exports.addFeedbackPhoto = addFeedbackPhoto;
exports.sendFeedback = sendFeedback;
exports.listMyFeedback = listMyFeedback;
exports.markMyAnswersSeen = markMyAnswersSeen;
exports.discardFeedbackPhotos = discardFeedbackPhotos;
exports.deleteFeedbackOf = deleteFeedbackOf;
exports.clearDiscardedPhotos = clearDiscardedPhotos;
exports.deleteOldFeedbackPhotos = deleteOldFeedbackPhotos;
/**
 * "App problem or idea": what customers, shop people and drivers tell NearCart about the apps
 * themselves. One table for all three; customers come in through NearCart over the marketplace bridge.
 *
 * A photo is uploaded first and belongs to nobody but its sender until the report is sent. One that
 * has to go is first marked `discardedAt`: its row stays until the stored image is really deleted.
 */
const client_1 = require("@prisma/client");
const prisma_1 = require("../../config/prisma");
const push_notification_service_1 = require("../../services/push-notification.service");
const ApiError_1 = require("../../utils/ApiError");
const evidenceImage_1 = require("../../utils/evidenceImage");
const prismaErrors_1 = require("../../utils/prismaErrors");
const uploads_service_1 = require("../uploads/uploads.service");
const DAY = 24 * 60 * 60_000;
const MAX_REPORTS_PER_DAY = 10;
const MAX_PHOTOS_PER_DAY = 40;
const MINE_SIZE = 50;
const KEEP_UNSENT_MS = DAY;
const KEEP_CLOSED_MS = 90 * DAY;
const CLEAR_BATCH = 200;
const CLEAR_AT_ONCE = 5;
const withPhotos = { photos: { orderBy: { position: "asc" } } };
const ownedBy = ({ source, reporterId }) => ({ source, reporterId });
const lastDay = () => ({ createdAt: { gt: new Date(Date.now() - DAY) } });
const photoLinks = (photos) => photos.map((photo) => (0, uploads_service_1.feedbackPhotoViewUrl)(photo.photoUrl)).filter((url) => url !== null);
exports.photoLinks = photoLinks;
function mineView(row) {
    return {
        id: row.id,
        kind: row.kind,
        status: row.status,
        text: row.text,
        photos: (0, exports.photoLinks)(row.photos),
        answer: row.answer,
        answeredAt: row.answeredAt?.toISOString() ?? null,
        answerSeen: row.answerSeenAt !== null,
        createdAt: row.createdAt.toISOString(),
    };
}
async function reporterOf(db, sender) {
    if (sender.source === client_1.AppFeedbackSource.CUSTOMER)
        return { name: sender.name, phone: sender.phone };
    if (sender.source === client_1.AppFeedbackSource.SHOP) {
        const user = await db.user.findFirst({ where: { id: sender.reporterId, isActive: true }, select: { fullName: true } });
        if (user)
            return { name: user.fullName, phone: null };
    }
    else {
        const driver = await db.driver.findFirst({
            where: { id: sender.reporterId, status: { not: client_1.DriverStatus.SUSPENDED } },
            select: { fullName: true, phone: true },
        });
        if (driver)
            return { name: driver.fullName, phone: driver.phone };
    }
    throw ApiError_1.ApiError.unauthorized("Please log in again");
}
async function assertPhotosLeft(db, sender, max) {
    if ((await db.appFeedbackPhoto.count({ where: { ...ownedBy(sender), ...lastDay() } })) > max) {
        throw new ApiError_1.ApiError(429, `You can add ${MAX_PHOTOS_PER_DAY} photos a day. Please try again tomorrow.`, { code: "TOO_MANY_PHOTOS" });
    }
}
async function addFeedbackPhoto(sender, image) {
    // Before the work of storing it; the count that decides is below.
    await assertPhotosLeft(prisma_1.prisma, sender, MAX_PHOTOS_PER_DAY - 1);
    const { url } = await (0, uploads_service_1.uploadImageToCloudinary)({
        fileBuffer: await (0, evidenceImage_1.normalizeEvidenceImage)(image),
        originalFilename: "feedback-photo.jpg",
        scope: "general",
        // Not the person: the row knows whose it is, and that goes with the account.
        ownerId: "app-feedback",
        feedbackPhoto: true,
    });
    try {
        return await prisma_1.prisma.$transaction(async (tx) => {
            // Created first: that takes the write lock, so photos sent together are all counted.
            const photo = await tx.appFeedbackPhoto.create({ data: { ...ownedBy(sender), photoUrl: url }, select: { id: true } });
            await assertPhotosLeft(tx, sender, MAX_PHOTOS_PER_DAY);
            return photo;
        });
    }
    catch (error) {
        const gone = await (0, uploads_service_1.deleteCloudinaryImage)(url).catch(() => false);
        if (!gone)
            console.warn(`[app-feedback] A photo that was not saved is still stored: ${url}`);
        throw error;
    }
}
async function sendFeedback(sender, input) {
    const key = { source_reporterId_clientRequestId: { ...ownedBy(sender), clientRequestId: input.clientRequestId } };
    const find = () => prisma_1.prisma.appFeedback.findUnique({ where: key, include: withPhotos });
    // Before anything else: a retry of a report that did arrive is never refused.
    const earlier = await find();
    if (earlier)
        return mineView(earlier);
    const { name, phone } = await reporterOf(prisma_1.prisma, sender);
    const photoIds = [...new Set(input.photoIds)];
    try {
        const row = await prisma_1.prisma.$transaction(async (tx) => {
            // Created first: that takes the write lock, so everything below is checked for one report at a time.
            const { id } = await tx.appFeedback.create({
                data: {
                    ...ownedBy(sender),
                    reporterName: name,
                    reporterPhone: phone,
                    organizationId: sender.source === client_1.AppFeedbackSource.SHOP ? sender.organizationId : null,
                    kind: input.kind,
                    text: input.text,
                    appVersion: input.appVersion || null,
                    device: input.device || null,
                    screen: input.screen || null,
                    clientRequestId: input.clientRequestId,
                },
                select: { id: true },
            });
            // The account may have been deleted since the login was checked.
            await reporterOf(tx, sender);
            if ((await tx.appFeedback.count({ where: { ...ownedBy(sender), ...lastDay() } })) > MAX_REPORTS_PER_DAY) {
                throw new ApiError_1.ApiError(429, `You can send ${MAX_REPORTS_PER_DAY} a day. Please try again tomorrow.`, { code: "TOO_MANY_REPORTS" });
            }
            for (const [position, photoId] of photoIds.entries()) {
                const { count } = await tx.appFeedbackPhoto.updateMany({
                    where: { id: photoId, ...ownedBy(sender), feedbackId: null, discardedAt: null },
                    data: { feedbackId: id, position },
                });
                if (count !== 1)
                    throw ApiError_1.ApiError.badRequest("Add the photo again");
            }
            return tx.appFeedback.findUniqueOrThrow({ where: { id }, include: withPhotos });
        });
        tellAdmins(row);
        return mineView(row);
    }
    catch (error) {
        if ((0, prismaErrors_1.isUniqueConstraintError)(error)) {
            // The same report arrived twice at the same moment.
            const existing = await find();
            if (existing)
                return mineView(existing);
        }
        throw error;
    }
}
async function listMyFeedback(sender) {
    const rows = await prisma_1.prisma.appFeedback.findMany({
        where: ownedBy(sender),
        include: withPhotos,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: MINE_SIZE,
    });
    return { items: rows.map(mineView) };
}
async function markMyAnswersSeen(sender) {
    await prisma_1.prisma.appFeedback.updateMany({
        where: { ...ownedBy(sender), answeredAt: { not: null }, answerSeenAt: null },
        data: { answerSeenAt: new Date() },
    });
    return { ok: true };
}
const FROM = { CUSTOMER: "a customer", SHOP: "a shop", DRIVER: "a driver" };
/** One after the other, so that two reports at once don't both find no unread alert. */
let alerting = Promise.resolve();
/** Without the person's words or name: alerts stay after an account is deleted. */
function tellAdmins(row) {
    alerting = alerting
        .then(async () => {
        if (await prisma_1.prisma.adminAlert.count({ where: { type: "APP_FEEDBACK", readAt: null } }))
            return;
        await (0, push_notification_service_1.sendPushToAdmins)({
            title: row.kind === "BUG" ? "New app problem" : "New idea for the app",
            body: `From ${FROM[row.source]}. See Bugs and ideas.`,
            data: { type: "APP_FEEDBACK", feedbackId: row.id },
            quiet: true,
        });
    })
        .catch((error) => console.warn(`[app-feedback] Could not tell the admins about report ${row.id}`, error));
}
/** Takes photos away from their report and person. Call clearDiscardedPhotos once that is saved. */
function discardFeedbackPhotos(db, where) {
    return db.appFeedbackPhoto.updateMany({
        where: { ...where, discardedAt: null },
        data: { discardedAt: new Date(), feedbackId: null, reporterId: "" },
    });
}
/** Everything one person sent, for a deleted account. Call clearDiscardedPhotos once that is saved. */
async function deleteFeedbackOf(db, source, reporterId) {
    await discardFeedbackPhotos(db, { source, reporterId });
    await db.appFeedback.deleteMany({ where: { source, reporterId } });
}
/** Deletes the stored images. One that can't be deleted now is tried again by the hourly job. Never throws. */
async function clearDiscardedPhotos() {
    let cleared = 0;
    try {
        const photos = await prisma_1.prisma.appFeedbackPhoto.findMany({
            where: { discardedAt: { not: null } },
            select: { id: true, photoUrl: true },
            orderBy: { discardedAt: "asc" },
            take: CLEAR_BATCH,
        });
        for (let start = 0; start < photos.length; start += CLEAR_AT_ONCE) {
            await Promise.all(photos.slice(start, start + CLEAR_AT_ONCE).map(async ({ id, photoUrl }) => {
                const gone = await (0, uploads_service_1.deleteCloudinaryImage)(photoUrl).catch(() => false);
                if (gone) {
                    cleared += (await prisma_1.prisma.appFeedbackPhoto.deleteMany({ where: { id } })).count;
                    return;
                }
                console.warn(`[app-feedback] Could not delete photo ${id}, it is tried again later`);
                // To the back of the queue, so that it can't keep others waiting.
                await prisma_1.prisma.appFeedbackPhoto.updateMany({ where: { id }, data: { discardedAt: new Date() } });
            }));
        }
    }
    catch (error) {
        console.warn("[app-feedback] Could not delete photos", error);
    }
    return cleared;
}
/** Photos never sent go after a day, those of a finished report after 90. */
async function deleteOldFeedbackPhotos(now = new Date()) {
    await discardFeedbackPhotos(prisma_1.prisma, { feedbackId: null, createdAt: { lt: new Date(now.getTime() - KEEP_UNSENT_MS) } });
    await discardFeedbackPhotos(prisma_1.prisma, { feedback: { is: { closedAt: { lt: new Date(now.getTime() - KEEP_CLOSED_MS) } } } });
    return clearDiscardedPhotos();
}
