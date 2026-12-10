/**
 * Driver delivery streaks on a server that is not on UTC.
 *
 * The streak walk starts at the server's LOCAL midnight but used to key delivery days by their UTC
 * date. East of UTC (India) local midnight falls on the previous UTC day, so a driver who
 * delivered today and yesterday was shown a current streak of 1 (often 0) and a best streak of 1.
 * Pinning TZ here makes the check deterministic on any machine.
 */
process.env.TZ = "Asia/Kolkata";

import { describe, expect, it } from "vitest";
import request from "supertest";

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { getSuperAdminToken } from "../helpers/auth";
import { createOrgWithGeoBranch, createSalesOrder, createTestVariant } from "../helpers/catalog";
import { setupVerifiedDriver } from "../helpers/driver";

// Shillong — dedicated to this file; the driver stays offline so nothing can match it anyway.
const BRANCH_ORIGIN = { lat: 25.5788, lng: 91.8933 };

function localNoon(daysAgo: number) {
  const date = new Date();
  date.setDate(date.getDate() - daysAgo);
  date.setHours(12, 0, 0, 0);
  return date;
}

describe("driver performance summary: streaks", () => {
  it("counts today and yesterday (server-local days) as a 2-day streak", async () => {
    const token = await getSuperAdminToken();
    const { organizationId, branchId } = await createOrgWithGeoBranch(token, {
      latitude: BRANCH_ORIGIN.lat,
      longitude: BRANCH_ORIGIN.lng,
    });
    const variant = await createTestVariant(token, organizationId);
    const driver = await setupVerifiedDriver(token, {
      latitude: BRANCH_ORIGIN.lat,
      longitude: BRANCH_ORIGIN.lng,
      available: false,
    });

    for (const daysAgo of [0, 1]) {
      const orderId = await createSalesOrder(token, organizationId, branchId, variant);
      await prisma.salesOrder.update({
        where: { id: orderId },
        data: {
          status: "DELIVERED",
          assignedDriverId: driver.driverId,
          deliveredAt: localNoon(daysAgo),
        },
      });
    }

    const response = await request(app)
      .get("/api/driver/performance/summary?range=all")
      .set("Authorization", `Bearer ${driver.token}`);

    expect(response.status).toBe(200);
    expect(response.body.data.currentStreakDays).toBe(2);
    expect(response.body.data.bestStreakDays).toBe(2);
  });
});
