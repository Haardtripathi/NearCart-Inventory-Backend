import { Prisma, SalesOrderStatus, UserRole } from "@prisma/client";

import { prisma } from "../../config/prisma";
import { sendPushToOrgStaff } from "../../services/push-notification.service";
import type { DbClient } from "../../types/prisma";
import { ApiError } from "../../utils/ApiError";

/** Fewer than this, and a driver could tell which customer gave which stars. */
const MIN_RATINGS_FOR_DRIVER = 5;

export interface OrderFeedback {
  /** Hash of the NearCart account: orders from before 2026-12-25 don't carry it. */
  customerKey: string;
  driverRating?: number | null;
  /** "Don't send this driver again". False takes it back. */
  avoidDriver?: boolean;
  shopReview?: { rating: number; comment?: string | null };
}

/** What the customer says about a delivered order. The review of the shop itself stays in NearCart. */
export async function receiveOrderFeedback(organizationId: string, externalOrderId: string, input: OrderFeedback) {
  const order = await prisma.salesOrder.findUnique({
    where: { externalOrderId },
    select: { id: true, organizationId: true, branchId: true, orderNumber: true, status: true, assignedDriverId: true },
  });
  if (!order || order.organizationId !== organizationId) throw ApiError.notFound("No sales order found for this externalOrderId");
  if (order.status !== SalesOrderStatus.DELIVERED) throw ApiError.conflict("This order is not delivered yet");

  const driverId = order.assignedDriverId;
  if (driverId && input.driverRating !== undefined) {
    await prisma.salesOrder.update({ where: { id: order.id }, data: { driverRating: input.driverRating } });
  }
  if (driverId && input.avoidDriver !== undefined) {
    const customerKey_driverId = { customerKey: input.customerKey, driverId };
    if (input.avoidDriver) {
      await prisma.avoidedDriver.upsert({ where: { customerKey_driverId }, create: customerKey_driverId, update: {} });
    } else {
      await prisma.avoidedDriver.deleteMany({ where: customerKey_driverId });
    }
  }

  if (input.shopReview) {
    const { rating, comment } = input.shopReview;
    void sendPushToOrgStaff(
      organizationId,
      {
        title: `New review: ${rating} of 5 stars`,
        body: comment ? `"${comment.slice(0, 140)}"` : `For order #${order.orderNumber}`,
        data: { type: "NEW_REVIEW" },
        channelId: "default",
      },
      { branchId: order.branchId, roles: [UserRole.ORG_ADMIN, UserRole.MANAGER] },
    ).catch((error) => console.warn(`[feedback] Could not tell the shop about the review of order ${order.id}`, error));
  }
}

export async function avoidedDriverIds(db: DbClient, customerKey: string | null | undefined): Promise<string[]> {
  if (!customerKey) return [];
  const rows = await db.avoidedDriver.findMany({ where: { customerKey }, select: { driverId: true } });
  return rows.map((row) => row.driverId);
}

/** What `declinedByDriverIds` starts with: drivers the customer doesn't want count as "said no". */
export async function avoidedDriversOf(db: DbClient, customerKey: string | null | undefined) {
  const ids = await avoidedDriverIds(db, customerKey);
  return ids.length > 0 ? ids : Prisma.DbNull;
}

export interface DriverRating {
  average: number;
  count: number;
}

export async function driverRatings(driverIds: string[]): Promise<Map<string, DriverRating>> {
  if (driverIds.length === 0) return new Map();
  const rows = await prisma.salesOrder.groupBy({
    by: ["assignedDriverId"],
    where: { assignedDriverId: { in: driverIds }, status: SalesOrderStatus.DELIVERED, driverRating: { not: null } },
    _avg: { driverRating: true },
    _count: { driverRating: true },
  });
  return new Map(
    rows.map((row) => [row.assignedDriverId!, { average: Math.round((row._avg.driverRating ?? 0) * 10) / 10, count: row._count.driverRating }]),
  );
}

/** The driver's own stars. `average` stays null until enough customers rated. */
export async function ownDriverRating(driverId: string) {
  const rating = (await driverRatings([driverId])).get(driverId);
  return { count: rating?.count ?? 0, average: rating && rating.count >= MIN_RATINGS_FOR_DRIVER ? rating.average : null, shownFrom: MIN_RATINGS_FOR_DRIVER };
}
