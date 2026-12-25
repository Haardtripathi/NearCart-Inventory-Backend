import type { Prisma, ServiceNotice } from "@prisma/client";

import { prisma } from "../../config/prisma";
import { sendPushToTokens, sendPushToOrgStaff } from "../../services/push-notification.service";
import { ApiError } from "../../utils/ApiError";
import { haversineKm } from "../dispatch/dispatch.planner";
import type { CreateNoticeInput } from "./notices.validation";

/**
 * NearCart's own message to everyone in an area: heavy rain, a curfew, Uttarayan, a settlement
 * change. With `pausesOrders` customers there can't place new orders until it ends; orders that
 * are running go on as normal.
 */

interface Point {
  latitude: number;
  longitude: number;
}

const running = (): Prisma.ServiceNoticeWhereInput => ({ endedEarlyAt: null, endsAt: { gt: new Date() } });
const timeOf = (date: Date) => date.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", hour: "numeric", minute: "2-digit" });

export function covers(notice: Pick<ServiceNotice, "latitude" | "longitude" | "radiusKm">, point: Point | null): boolean {
  if (notice.radiusKm == null || notice.latitude == null || notice.longitude == null) return true;
  return point !== null && haversineKm({ latitude: notice.latitude, longitude: notice.longitude }, point) <= notice.radiusKm;
}

/** What a shop, a driver or a customer sees. */
const publicView = ({ id, title, message, pausesOrders, areaName, endsAt }: ServiceNotice) => ({ id, title, message, pausesOrders, areaName, endsAt });

async function runningFor(audience: "SHOPS" | "DRIVERS" | "CUSTOMERS") {
  return prisma.serviceNotice.findMany({
    where: { ...running(), audience: { in: ["ALL", audience] } },
    orderBy: [{ pausesOrders: "desc" }, { createdAt: "desc" }],
    take: 20,
  });
}

export async function noticesForShop(organizationId: string, branchIds?: string[]) {
  const [notices, branches] = await Promise.all([
    runningFor("SHOPS"),
    prisma.branch.findMany({
      where: { organizationId, isActive: true, ...(branchIds ? { id: { in: branchIds } } : {}) },
      select: { latitude: true, longitude: true },
    }),
  ]);
  return notices.filter((notice) => [null, ...branches.map(pointOf)].some((point) => covers(notice, point))).map(publicView);
}

export async function noticesForDriver(driverId: string) {
  const [notices, driver] = await Promise.all([
    runningFor("DRIVERS"),
    prisma.driver.findUniqueOrThrow({ where: { id: driverId }, select: { lastKnownLatitude: true, lastKnownLongitude: true } }),
  ]);
  const point = pointOf({ latitude: driver.lastKnownLatitude, longitude: driver.lastKnownLongitude });
  return notices.filter((notice) => covers(notice, point)).map(publicView);
}

/** With their places: NearCart decides whom each one concerns. */
export async function noticesForCustomers() {
  return (await runningFor("CUSTOMERS")).map((notice) => ({
    ...publicView(notice), latitude: notice.latitude, longitude: notice.longitude, radiusKm: notice.radiusKm,
  }));
}

export async function listNotices() {
  const [now, past] = await Promise.all([
    prisma.serviceNotice.findMany({ where: running(), orderBy: { createdAt: "desc" } }),
    prisma.serviceNotice.findMany({ where: { NOT: running() }, orderBy: { createdAt: "desc" }, take: 10 }),
  ]);
  return { running: now, past };
}

/** Shops to choose as the middle of an area. */
export async function listNoticePlaces(search: string) {
  const branches = await prisma.branch.findMany({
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

export async function createNotice(adminId: string, input: CreateNoticeInput) {
  const branch = input.area
    ? await prisma.branch.findUnique({ where: { id: input.area.branchId }, select: { name: true, latitude: true, longitude: true } })
    : null;
  if (input.area && (branch?.latitude == null || branch.longitude == null)) throw ApiError.badRequest("This shop has no place on the map");

  const notice = await prisma.serviceNotice.create({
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
  if (notice.pausesOrders) tellShopsAndDrivers(notice, `No new orders until ${timeOf(notice.endsAt)}`, `${notice.title}. ${notice.message}`);
  return notice;
}

/** Before its time. Ending it twice changes nothing. */
export async function endNotice(id: string) {
  const { count } = await prisma.serviceNotice.updateMany({ where: { ...running(), id }, data: { endedEarlyAt: new Date() } });
  const notice = await prisma.serviceNotice.findUnique({ where: { id } });
  if (!notice) throw ApiError.notFound("This notice doesn't exist");
  if (count > 0 && notice.pausesOrders) tellShopsAndDrivers(notice, "NearCart takes orders again", "Customers near you can order from now on.");
  return notice;
}

const pointOf = ({ latitude, longitude }: { latitude: number | null; longitude: number | null }): Point | null =>
  latitude == null || longitude == null ? null : { latitude, longitude };

function tellShopsAndDrivers(notice: ServiceNotice, title: string, body: string) {
  const push = { title, body, data: { type: "SERVICE_NOTICE" }, channelId: "default" as const };
  void (async () => {
    const [branches, drivers] = await Promise.all([
      prisma.branch.findMany({
        where: { isActive: true, organization: { deletedAt: null } },
        select: { organizationId: true, latitude: true, longitude: true },
      }),
      prisma.driver.findMany({
        where: { status: "VERIFIED", isAvailableForAssignment: true },
        select: { id: true, lastKnownLatitude: true, lastKnownLongitude: true },
      }),
    ]);
    const shops = new Set(branches.filter((branch) => covers(notice, pointOf(branch))).map((branch) => branch.organizationId));
    for (const organizationId of shops) await sendPushToOrgStaff(organizationId, push);

    const nearby = drivers.filter((driver) => covers(notice, pointOf({ latitude: driver.lastKnownLatitude, longitude: driver.lastKnownLongitude })));
    const devices = await prisma.deviceToken.findMany({
      where: { ownerType: "DRIVER", ownerId: { in: nearby.map((driver) => driver.id) } },
      select: { expoPushToken: true },
    });
    await sendPushToTokens({ ...push, tokens: devices.map((device) => device.expoPushToken) });
  })().catch((error) => console.warn(`[notices] Could not tell everyone about notice ${notice.id}`, error));
}
