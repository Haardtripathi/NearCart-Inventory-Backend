import { prisma } from "../../config/prisma";
import { ApiError } from "../../utils/ApiError";

const alertInclude = {
  driver: { select: { id: true, fullName: true, phone: true, vehicleType: true, vehicleNumber: true, lastKnownLatitude: true, lastKnownLongitude: true, lastLocationAt: true } },
} as const;

/** Open calls for help first, then the last closed ones. */
export async function listSosAlerts() {
  const [open, closed] = await Promise.all([
    prisma.driverSosAlert.findMany({ where: { resolvedAt: null }, orderBy: { createdAt: "desc" }, take: 50, include: alertInclude }),
    prisma.driverSosAlert.findMany({ where: { resolvedAt: { not: null } }, orderBy: { resolvedAt: "desc" }, take: 20, include: alertInclude }),
  ]);
  return { open, closed };
}

export async function resolveSosAlert(adminId: string, alertId: string, note: string | undefined) {
  const { count } = await prisma.driverSosAlert.updateMany({
    where: { id: alertId, resolvedAt: null },
    data: { resolvedAt: new Date(), resolvedById: adminId, note: note ?? null },
  });
  const alert = await prisma.driverSosAlert.findUnique({ where: { id: alertId }, include: alertInclude });
  if (!alert) throw ApiError.notFound("This alert doesn't exist");
  if (count === 0 && alert.resolvedById !== adminId) throw ApiError.conflict("Another admin has already closed this alert");
  return alert;
}
