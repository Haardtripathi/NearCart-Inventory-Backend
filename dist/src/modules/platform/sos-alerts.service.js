"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.listSosAlerts = listSosAlerts;
exports.resolveSosAlert = resolveSosAlert;
const prisma_1 = require("../../config/prisma");
const ApiError_1 = require("../../utils/ApiError");
const alertInclude = {
    driver: { select: { id: true, fullName: true, phone: true, vehicleType: true, vehicleNumber: true, lastKnownLatitude: true, lastKnownLongitude: true, lastLocationAt: true } },
};
/** Open calls for help first, then the last closed ones. */
async function listSosAlerts() {
    const [open, closed] = await Promise.all([
        prisma_1.prisma.driverSosAlert.findMany({ where: { resolvedAt: null }, orderBy: { createdAt: "desc" }, take: 50, include: alertInclude }),
        prisma_1.prisma.driverSosAlert.findMany({ where: { resolvedAt: { not: null } }, orderBy: { resolvedAt: "desc" }, take: 20, include: alertInclude }),
    ]);
    return { open, closed };
}
async function resolveSosAlert(adminId, alertId, note) {
    const { count } = await prisma_1.prisma.driverSosAlert.updateMany({
        where: { id: alertId, resolvedAt: null },
        data: { resolvedAt: new Date(), resolvedById: adminId, note: note ?? null },
    });
    const alert = await prisma_1.prisma.driverSosAlert.findUnique({ where: { id: alertId }, include: alertInclude });
    if (!alert)
        throw ApiError_1.ApiError.notFound("This alert doesn't exist");
    if (count === 0 && alert.resolvedById !== adminId)
        throw ApiError_1.ApiError.conflict("Another admin has already closed this alert");
    return alert;
}
