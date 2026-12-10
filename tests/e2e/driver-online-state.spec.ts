import { describe, expect, it } from "vitest";
import request from "supertest";

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import {
  sweepStaleDriverAssignments,
  sweepUnreachableOnlineDrivers,
} from "../../src/modules/driver-orders/driver-orders.service";
import { upsertDeviceToken } from "../../src/services/device-tokens.service";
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
import { uniqueSuffix } from "../helpers/ids";

// Kolkata — dedicated to this file so its drivers never match another spec's orders.
const BRANCH_ORIGIN = { lat: 22.5726, lng: 88.3639 };

async function isOnline(driverId: string) {
  const driver = await prisma.driver.findUniqueOrThrow({ where: { id: driverId }, select: { isAvailableForAssignment: true } });
  return driver.isAvailableForAssignment;
}

describe("driver online/offline state stays honest", () => {
  it("a push token belongs only to the account that registered it last", async () => {
    const token = `ExponentPushToken[test-${uniqueSuffix()}]`;
    const userA = `user-a-${uniqueSuffix()}`;
    const userB = `user-b-${uniqueSuffix()}`;

    await upsertDeviceToken("USER", userA, { expoPushToken: token, platform: "android" });
    await upsertDeviceToken("USER", userB, { expoPushToken: token, platform: "android" });

    const rows = await prisma.deviceToken.findMany({ where: { expoPushToken: token } });
    expect(rows.map((row) => row.ownerId)).toEqual([userB]);
  });

  it("GET /driver/availability reports the server's state, and logout takes the driver offline", async () => {
    const adminToken = await getSuperAdminToken();
    const driver = await setupVerifiedDriver(adminToken, { latitude: BRANCH_ORIGIN.lat, longitude: BRANCH_ORIGIN.lng });

    const before = await request(app).get("/api/driver/availability").set("Authorization", `Bearer ${driver.token}`);
    expect(before.status).toBe(200);
    expect(before.body.data).toMatchObject({ isAvailableForAssignment: true, isMatchable: true });

    // setupVerifiedDriver doesn't keep the refresh token, so log in again for one.
    const row = await prisma.driver.findUniqueOrThrow({ where: { id: driver.driverId }, select: { phone: true } });
    const login = await request(app).post("/api/driver-auth/login").send({ phone: row.phone, password: "DriverPass123!" });
    expect(login.status).toBe(200);

    const pushToken = `ExponentPushToken[logout-${driver.driverId}]`;
    const registered = await request(app)
      .post("/api/driver/device-token")
      .set("Authorization", `Bearer ${login.body.token}`)
      .send({ expoPushToken: pushToken, platform: "android" });
    expect(registered.status).toBe(200);

    const logout = await request(app)
      .post("/api/driver-auth/logout")
      .send({ refreshToken: login.body.refreshToken, expoPushToken: pushToken });
    expect(logout.status).toBe(200);
    expect(await isOnline(driver.driverId)).toBe(false);
    // The signed-out phone no longer receives this driver's pushes.
    expect(await prisma.deviceToken.count({ where: { expoPushToken: pushToken } })).toBe(0);
  });

  it("switches an online driver offline once their phone has been silent too long, but not one mid-delivery", async () => {
    const adminToken = await getSuperAdminToken();
    const quiet = await setupVerifiedDriver(adminToken, { latitude: BRANCH_ORIGIN.lat, longitude: BRANCH_ORIGIN.lng });
    const fresh = await setupVerifiedDriver(adminToken, { latitude: BRANCH_ORIGIN.lat, longitude: BRANCH_ORIGIN.lng });

    const longAgo = new Date(Date.now() - 2 * 60 * 60_000);
    await prisma.driver.update({ where: { id: quiet.driverId }, data: { lastLocationAt: longAgo } });

    await sweepUnreachableOnlineDrivers();

    expect(await isOnline(quiet.driverId)).toBe(false);
    expect(await isOnline(fresh.driverId)).toBe(true);

    const availability = await request(app).get("/api/driver/availability").set("Authorization", `Bearer ${quiet.token}`);
    expect(availability.body.data).toMatchObject({ isAvailableForAssignment: false, isMatchable: false });

    // Same silence, but carrying an order: left alone.
    const { organizationId, branchId } = await createOrgWithGeoBranch(adminToken, {
      latitude: BRANCH_ORIGIN.lat,
      longitude: BRANCH_ORIGIN.lng,
    });
    const { productId, variantId } = await createTestVariant(adminToken, organizationId);
    const orderId = await createSalesOrder(adminToken, organizationId, branchId, { productId, variantId });
    await confirmSalesOrder(adminToken, organizationId, orderId);
    const drop = offsetCoords(BRANCH_ORIGIN, { north: 1, east: 0 });
    await setDeliveryAddressCoords(orderId, { latitude: drop.lat, longitude: drop.lng });
    const ready = await markSalesOrderReady(adminToken, organizationId, orderId);
    expect(ready.assignedDriverId).toBe(fresh.driverId);

    await prisma.driver.update({ where: { id: fresh.driverId }, data: { lastLocationAt: longAgo } });
    await sweepUnreachableOnlineDrivers();
    expect(await isOnline(fresh.driverId)).toBe(true);

    // Clean up so this order can't be dispatched to another spec's driver later.
    await prisma.salesOrder.update({ where: { id: orderId }, data: { status: "CANCELLED", assignedDriverId: null } });
  });

  it("a driver who no-shows an assignment is taken offline so the next order skips them", async () => {
    const adminToken = await getSuperAdminToken();
    const origin = offsetCoords(BRANCH_ORIGIN, { north: 40, east: 0 });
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

    await prisma.salesOrder.update({
      where: { id: orderId },
      data: { assignedAt: new Date(Date.now() - 60 * 60_000) },
    });
    await sweepStaleDriverAssignments();

    const order = await prisma.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { assignedDriverId: true } });
    expect(order.assignedDriverId).toBeNull();
    expect(await isOnline(driver.driverId)).toBe(false);

    await prisma.salesOrder.update({ where: { id: orderId }, data: { status: "CANCELLED" } });
  });
});
