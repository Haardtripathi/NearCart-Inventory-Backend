"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.covers = covers;
exports.noticesForShop = noticesForShop;
exports.noticesForDriver = noticesForDriver;
exports.noticesForCustomers = noticesForCustomers;
exports.listNotices = listNotices;
exports.listNoticePlaces = listNoticePlaces;
exports.createNotice = createNotice;
exports.endNotice = endNotice;
const prisma_1 = require("../../config/prisma");
const push_notification_service_1 = require("../../services/push-notification.service");
const ApiError_1 = require("../../utils/ApiError");
const dispatch_planner_1 = require("../dispatch/dispatch.planner");
const running = () => ({ endedEarlyAt: null, endsAt: { gt: new Date() } });
const timeOf = (date) => date.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", hour: "numeric", minute: "2-digit" });
function covers(notice, point) {
    if (notice.radiusKm == null || notice.latitude == null || notice.longitude == null)
        return true;
    return point !== null && (0, dispatch_planner_1.haversineKm)({ latitude: notice.latitude, longitude: notice.longitude }, point) <= notice.radiusKm;
}
/** What a shop, a driver or a customer sees. */
const publicView = ({ id, title, message, pausesOrders, areaName, endsAt }) => ({ id, title, message, pausesOrders, areaName, endsAt });
async function runningFor(audience) {
    return prisma_1.prisma.serviceNotice.findMany({
        where: { ...running(), audience: { in: ["ALL", audience] } },
        orderBy: [{ pausesOrders: "desc" }, { createdAt: "desc" }],
        take: 20,
    });
}
async function noticesForShop(organizationId, branchIds) {
    const [notices, branches] = await Promise.all([
        runningFor("SHOPS"),
        prisma_1.prisma.branch.findMany({
            where: { organizationId, isActive: true, ...(branchIds ? { id: { in: branchIds } } : {}) },
            select: { latitude: true, longitude: true },
        }),
    ]);
    return notices.filter((notice) => [null, ...branches.map(pointOf)].some((point) => covers(notice, point))).map(publicView);
}
async function noticesForDriver(driverId) {
    const [notices, driver] = await Promise.all([
        runningFor("DRIVERS"),
        prisma_1.prisma.driver.findUniqueOrThrow({ where: { id: driverId }, select: { lastKnownLatitude: true, lastKnownLongitude: true } }),
    ]);
    const point = pointOf({ latitude: driver.lastKnownLatitude, longitude: driver.lastKnownLongitude });
    return notices.filter((notice) => covers(notice, point)).map(publicView);
}
/** With their places: NearCart decides whom each one concerns. */
async function noticesForCustomers() {
    return (await runningFor("CUSTOMERS")).map((notice) => ({
        ...publicView(notice), latitude: notice.latitude, longitude: notice.longitude, radiusKm: notice.radiusKm,
    }));
}
async function listNotices() {
    const [now, past] = await Promise.all([
        prisma_1.prisma.serviceNotice.findMany({ where: running(), orderBy: { createdAt: "desc" } }),
        prisma_1.prisma.serviceNotice.findMany({ where: { NOT: running() }, orderBy: { createdAt: "desc" }, take: 10 }),
    ]);
    return { running: now, past };
}
/** Shops to choose as the middle of an area. */
async function listNoticePlaces(search) {
    const branches = await prisma_1.prisma.branch.findMany({
        where: {
            isActive: true, latitude: { not: null }, longitude: { not: null }, organization: { deletedAt: null },
            ...(search ? { OR: [{ name: { contains: search } }, { city: { contains: search } }, { postalCode: { contains: search } }, { addressLine1: { contains: search } }, { organization: { name: { contains: search } } }] } : {}),
        },
        select: { id: true, name: true, addressLine1: true, city: true, organization: { select: { name: true } } },
        orderBy: { name: "asc" },
        take: 30,
    });
    return branches.map(({ organization, ...branch }) => ({ ...branch, shopName: organization.name }));
}
async function createNotice(adminId, input) {
    const branch = input.area
        ? await prisma_1.prisma.branch.findUnique({ where: { id: input.area.branchId }, select: { name: true, latitude: true, longitude: true } })
        : null;
    if (input.area && (branch?.latitude == null || branch.longitude == null))
        throw ApiError_1.ApiError.badRequest("This shop has no place on the map");
    const notice = await prisma_1.prisma.serviceNotice.create({
        data: {
            title: input.title,
            message: input.message,
            // Who can't order must be told, and so must the shops and drivers who wait for orders.
            audience: input.pausesOrders ? "ALL" : input.audience,
            pausesOrders: input.pausesOrders,
            endsAt: new Date(Date.now() + input.minutes * 60_000),
            createdById: adminId,
            ...(input.area && branch
                ? { areaName: `within ${input.area.radiusKm} km of ${branch.name}`, latitude: branch.latitude, longitude: branch.longitude, radiusKm: input.area.radiusKm }
                : {}),
        },
    });
    if (notice.pausesOrders)
        tellShopsAndDrivers(notice, `No new orders until ${timeOf(notice.endsAt)}`, `${notice.title}. ${notice.message}`);
    return notice;
}
/** Before its time. Ending it twice changes nothing. */
async function endNotice(id) {
    const { count } = await prisma_1.prisma.serviceNotice.updateMany({ where: { ...running(), id }, data: { endedEarlyAt: new Date() } });
    const notice = await prisma_1.prisma.serviceNotice.findUnique({ where: { id } });
    if (!notice)
        throw ApiError_1.ApiError.notFound("This notice doesn't exist");
    if (count > 0 && notice.pausesOrders)
        tellShopsAndDrivers(notice, "NearCart takes orders again", "Customers near you can order from now on.");
    return notice;
}
const pointOf = ({ latitude, longitude }) => latitude == null || longitude == null ? null : { latitude, longitude };
function tellShopsAndDrivers(notice, title, body) {
    const push = { title, body, data: { type: "SERVICE_NOTICE" }, channelId: "default" };
    void (async () => {
        const [branches, drivers] = await Promise.all([
            prisma_1.prisma.branch.findMany({
                where: { isActive: true, organization: { deletedAt: null } },
                select: { organizationId: true, latitude: true, longitude: true },
            }),
            prisma_1.prisma.driver.findMany({
                where: { status: "VERIFIED", isAvailableForAssignment: true },
                select: { id: true, lastKnownLatitude: true, lastKnownLongitude: true },
            }),
        ]);
        const shops = new Set(branches.filter((branch) => covers(notice, pointOf(branch))).map((branch) => branch.organizationId));
        for (const organizationId of shops)
            await (0, push_notification_service_1.sendPushToOrgStaff)(organizationId, push);
        const nearby = drivers.filter((driver) => covers(notice, pointOf({ latitude: driver.lastKnownLatitude, longitude: driver.lastKnownLongitude })));
        const devices = await prisma_1.prisma.deviceToken.findMany({
            where: { ownerType: "DRIVER", ownerId: { in: nearby.map((driver) => driver.id) } },
            select: { expoPushToken: true },
        });
        await (0, push_notification_service_1.sendPushToTokens)({ ...push, tokens: devices.map((device) => device.expoPushToken) });
    })().catch((error) => console.warn(`[notices] Could not tell everyone about notice ${notice.id}`, error));
}
