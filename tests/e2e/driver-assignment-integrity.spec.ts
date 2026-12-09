import { describe, expect, it } from "vitest";
import request from "supertest";

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { sweepStaleDriverAssignments } from "../../src/modules/driver-orders/driver-orders.service";
import { getSuperAdminToken } from "../helpers/auth";
import {
  confirmSalesOrder,
  createOrgWithGeoBranch,
  createSalesOrder,
  createTestVariant,
  markSalesOrderReady,
  setDeliveryAddressCoords,
} from "../helpers/catalog";
import { setupVerifiedDriver } from "../helpers/driver";
import { offsetCoords } from "../helpers/geo";

// Lucknow — dedicated to this file; every test moves 40 km north so they never share drivers.
const CITY = { lat: 26.8467, lng: 80.9462 };

async function readyOrderWithDriver(adminToken: string, northKm: number) {
  const origin = offsetCoords(CITY, { north: northKm, east: 0 });
  const { organizationId, branchId } = await createOrgWithGeoBranch(adminToken, {
    latitude: origin.lat,
    longitude: origin.lng,
  });
  const { productId, variantId } = await createTestVariant(adminToken, organizationId);
  const driver = await setupVerifiedDriver(adminToken, { latitude: origin.lat, longitude: origin.lng });

  const orderId = await createSalesOrder(adminToken, organizationId, branchId, { productId, variantId });
  await confirmSalesOrder(adminToken, organizationId, orderId);
  const drop = offsetCoords(origin, { north: 1, east: 0 });
  await setDeliveryAddressCoords(orderId, { latitude: drop.lat, longitude: drop.lng });
  const ready = await markSalesOrderReady(adminToken, organizationId, orderId);
  expect(ready.assignedDriverId).toBe(driver.driverId);

  return { origin, organizationId, branchId, orderId, driver };
}

async function cancelQuietly(orderId: string) {
  await prisma.salesOrder.update({ where: { id: orderId }, data: { status: "CANCELLED" } });
}

describe("driver assignment integrity", () => {
  it("a manual assign never takes an order away from the driver who already has it", async () => {
    const adminToken = await getSuperAdminToken();
    const { origin, organizationId, orderId, driver } = await readyOrderWithDriver(adminToken, 0);
    const other = await setupVerifiedDriver(adminToken, { latitude: origin.lat, longitude: origin.lng });

    const response = await request(app)
      .post(`/api/sales-orders/${orderId}/assign-driver`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("x-organization-id", organizationId)
      .send({ driverId: other.driverId });

    expect(response.status).toBe(409);
    const order = await prisma.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { assignedDriverId: true } });
    expect(order.assignedDriverId).toBe(driver.driverId);

    await cancelQuietly(orderId);
  });

  it("a manual assign refuses a driver who is offline", async () => {
    const adminToken = await getSuperAdminToken();
    const { origin, organizationId, orderId, driver } = await readyOrderWithDriver(adminToken, 40);

    // Release the auto-assigned driver so the order waits, then try an offline driver.
    await request(app).post(`/api/driver/orders/${orderId}/decline`).set("Authorization", `Bearer ${driver.token}`).expect(200);
    const offline = await setupVerifiedDriver(adminToken, { latitude: origin.lat, longitude: origin.lng, available: false });

    const response = await request(app)
      .post(`/api/sales-orders/${orderId}/assign-driver`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("x-organization-id", organizationId)
      .send({ driverId: offline.driverId });

    expect(response.status).toBe(409);
    expect(response.body.message).toMatch(/offline/i);
    const order = await prisma.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { assignedDriverId: true } });
    expect(order.assignedDriverId).toBeNull();

    await cancelQuietly(orderId);
  });

  it("an accepted assignment is not taken away while the driver rides to the shop", async () => {
    const adminToken = await getSuperAdminToken();
    const { orderId, driver } = await readyOrderWithDriver(adminToken, 80);

    const accept = await request(app).post(`/api/driver/orders/${orderId}/accept`).set("Authorization", `Bearer ${driver.token}`);
    expect(accept.status).toBe(200);
    expect(accept.body.data.acceptedOrderIds).toEqual([orderId]);
    // Idempotent.
    await request(app).post(`/api/driver/orders/${orderId}/accept`).set("Authorization", `Bearer ${driver.token}`).expect(200);

    const list = await request(app).get("/api/driver/orders").set("Authorization", `Bearer ${driver.token}`);
    expect(list.body.data[0].acceptedAt).toEqual(expect.any(String));

    // 20 minutes after assignment: past the no-show limit, well inside the accepted allowance.
    // Back-date the acceptance with it so it still counts as belonging to this assignment.
    const twentyMinAgo = new Date(Date.now() - 20 * 60_000);
    await prisma.salesOrder.update({ where: { id: orderId }, data: { assignedAt: twentyMinAgo } });
    await prisma.auditLog.updateMany({
      where: { entityId: orderId, action: "ORDER_DRIVER_ACCEPT" },
      data: { createdAt: new Date(twentyMinAgo.getTime() + 30_000) },
    });
    await sweepStaleDriverAssignments();

    let order = await prisma.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { assignedDriverId: true } });
    expect(order.assignedDriverId).toBe(driver.driverId);
    const row = await prisma.driver.findUniqueOrThrow({ where: { id: driver.driverId }, select: { isAvailableForAssignment: true } });
    expect(row.isAvailableForAssignment).toBe(true);

    // Past the accepted allowance too: now it is a no-show.
    const twoHoursAgo = new Date(Date.now() - 120 * 60_000);
    await prisma.salesOrder.update({ where: { id: orderId }, data: { assignedAt: twoHoursAgo } });
    await prisma.auditLog.updateMany({
      where: { entityId: orderId, action: "ORDER_DRIVER_ACCEPT" },
      data: { createdAt: new Date(twoHoursAgo.getTime() + 30_000) },
    });
    await sweepStaleDriverAssignments();
    order = await prisma.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { assignedDriverId: true } });
    expect(order.assignedDriverId).toBeNull();

    await cancelQuietly(orderId);
  });

  it("an acceptance from an earlier assignment of the same order does not count", async () => {
    const adminToken = await getSuperAdminToken();
    const { orderId, driver } = await readyOrderWithDriver(adminToken, 120);

    await request(app).post(`/api/driver/orders/${orderId}/accept`).set("Authorization", `Bearer ${driver.token}`).expect(200);
    // The acceptance predates the current assignment (as if the order had been re-assigned since).
    await prisma.auditLog.updateMany({
      where: { entityId: orderId, action: "ORDER_DRIVER_ACCEPT" },
      data: { createdAt: new Date(Date.now() - 60 * 60_000) },
    });
    await prisma.salesOrder.update({ where: { id: orderId }, data: { assignedAt: new Date(Date.now() - 20 * 60_000) } });

    await sweepStaleDriverAssignments();
    const order = await prisma.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { assignedDriverId: true } });
    expect(order.assignedDriverId).toBeNull();

    await cancelQuietly(orderId);
  });

  it("suspending a driver releases the orders they haven't collected, even one they arrived for", async () => {
    const adminToken = await getSuperAdminToken();
    const { origin, orderId, driver } = await readyOrderWithDriver(adminToken, 160);
    const backup = await setupVerifiedDriver(adminToken, { latitude: origin.lat, longitude: origin.lng });

    await request(app).post(`/api/driver/orders/${orderId}/arrived`).set("Authorization", `Bearer ${driver.token}`).expect(200);

    const suspend = await request(app)
      .patch(`/api/platform/drivers/${driver.driverId}/suspend`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(suspend.status).toBe(200);

    const order = await prisma.salesOrder.findUniqueOrThrow({
      where: { id: orderId },
      select: { assignedDriverId: true, arrivedForPickupAt: true },
    });
    expect(order.assignedDriverId).toBe(backup.driverId);
    expect(order.arrivedForPickupAt).toBeNull();
    const suspended = await prisma.driver.findUniqueOrThrow({
      where: { id: driver.driverId },
      select: { isAvailableForAssignment: true },
    });
    expect(suspended.isAvailableForAssignment).toBe(false);

    await cancelQuietly(orderId);
  });
});
