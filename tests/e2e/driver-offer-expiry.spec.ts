import { describe, expect, it } from "vitest";
import request from "supertest";

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import {
  countMissedOffers,
  expireUnacceptedOffers,
  sweepStaleDriverAssignments,
} from "../../src/modules/driver-orders/driver-orders.service";
import { getSuperAdminToken } from "../helpers/auth";
import {
  confirmSalesOrder,
  createOrgWithGeoBranch,
  createSalesOrder,
  createTestVariant,
  markSalesOrderReady,
  setDeliveryAddressCoords,
} from "../helpers/catalog";
import { setupVerifiedDriver, type TestDriver } from "../helpers/driver";
import { offsetCoords } from "../helpers/geo";

// Nagpur — dedicated to this file; every test moves 40 km north so they never share drivers.
const CITY = { lat: 21.1458, lng: 79.0882 };

type Shop = Awaited<ReturnType<typeof createShop>>;

async function createShop(adminToken: string, northKm: number) {
  const origin = offsetCoords(CITY, { north: northKm, east: 0 });
  const { organizationId, branchId } = await createOrgWithGeoBranch(adminToken, {
    latitude: origin.lat,
    longitude: origin.lng,
  });
  const { productId, variantId } = await createTestVariant(adminToken, organizationId);
  return { adminToken, origin, organizationId, branchId, productId, variantId };
}

/** A READY order at `shop`; returns its id and whoever dispatch gave it to. */
async function readyOrder(shop: Shop) {
  const orderId = await createSalesOrder(shop.adminToken, shop.organizationId, shop.branchId, {
    productId: shop.productId,
    variantId: shop.variantId,
  });
  await confirmSalesOrder(shop.adminToken, shop.organizationId, orderId);
  const drop = offsetCoords(shop.origin, { north: 1, east: 0 });
  await setDeliveryAddressCoords(orderId, { latitude: drop.lat, longitude: drop.lng });
  const ready = await markSalesOrderReady(shop.adminToken, shop.organizationId, orderId);
  return { orderId, assignedDriverId: ready.assignedDriverId as string | null };
}

/** The new apps send this header on every request; the server remembers it per driver. */
async function declareAcceptSupport(driver: TestDriver) {
  await request(app)
    .get("/api/driver/orders")
    .set("Authorization", `Bearer ${driver.token}`)
    .set("X-Driver-Client-Caps", "accept")
    .expect(200);
}

async function ageAssignment(orderId: string, seconds: number) {
  await prisma.salesOrder.update({
    where: { id: orderId },
    data: { assignedAt: new Date(Date.now() - seconds * 1000) },
  });
}

const orderRow = (orderId: string) =>
  prisma.salesOrder.findUniqueOrThrow({
    where: { id: orderId },
    select: { assignedDriverId: true, declinedByDriverIds: true, status: true },
  });

const isOnline = async (driverId: string) =>
  (await prisma.driver.findUniqueOrThrow({ where: { id: driverId }, select: { isAvailableForAssignment: true } }))
    .isAvailableForAssignment;

async function cancelQuietly(...orderIds: string[]) {
  await prisma.salesOrder.updateMany({ where: { id: { in: orderIds } }, data: { status: "CANCELLED" } });
}

describe("driver offer expiry", () => {
  it("an offer a new-app driver doesn't accept within 90 s goes to the next driver; the driver stays online", async () => {
    const adminToken = await getSuperAdminToken();
    const shop = await createShop(adminToken, 0);
    const first = await setupVerifiedDriver(adminToken, { latitude: shop.origin.lat, longitude: shop.origin.lng });
    await declareAcceptSupport(first);

    const { orderId, assignedDriverId } = await readyOrder(shop);
    expect(assignedDriverId).toBe(first.driverId);
    const backup = await setupVerifiedDriver(adminToken, { latitude: shop.origin.lat, longitude: shop.origin.lng });

    // The app is told when the offer runs out.
    const list = await request(app).get("/api/driver/orders").set("Authorization", `Bearer ${first.token}`);
    const deadline = new Date(list.body.data[0].offerExpiresAt).getTime();
    expect(deadline).toBeGreaterThan(Date.now() + 60_000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 90_000);

    // Not yet 90 s: nothing happens.
    await ageAssignment(orderId, 60);
    await expireUnacceptedOffers();
    expect((await orderRow(orderId)).assignedDriverId).toBe(first.driverId);

    await ageAssignment(orderId, 100);
    const result = await expireUnacceptedOffers();
    expect(result.expired).toBeGreaterThanOrEqual(1);

    const row = await orderRow(orderId);
    expect(row.assignedDriverId).toBe(backup.driverId);
    expect(JSON.stringify(row.declinedByDriverIds)).toContain(first.driverId);
    // One missed offer alone doesn't switch anyone offline.
    expect(await isOnline(first.driverId)).toBe(true);
    const audit = await prisma.auditLog.findFirst({
      where: { entityId: orderId, action: "ORDER_DRIVER_DECLINE" },
      orderBy: { createdAt: "desc" },
    });
    const meta = typeof audit?.meta === "string" ? JSON.parse(audit.meta) : audit?.meta;
    expect(meta).toMatchObject({ driverId: first.driverId, reason: "OFFER_EXPIRED" });

    await cancelQuietly(orderId);
  });

  it("drivers on an old app build (no accept support declared) keep the 10-minute window", async () => {
    const adminToken = await getSuperAdminToken();
    const shop = await createShop(adminToken, 40);
    const oldApp = await setupVerifiedDriver(adminToken, { latitude: shop.origin.lat, longitude: shop.origin.lng });

    const { orderId, assignedDriverId } = await readyOrder(shop);
    expect(assignedDriverId).toBe(oldApp.driverId);

    // 5 minutes without an accept — an old app never sends one — and the order stays theirs.
    await ageAssignment(orderId, 5 * 60);
    await expireUnacceptedOffers();
    await sweepStaleDriverAssignments();
    expect((await orderRow(orderId)).assignedDriverId).toBe(oldApp.driverId);
    expect(await isOnline(oldApp.driverId)).toBe(true);
    const list = await request(app).get("/api/driver/orders").set("Authorization", `Bearer ${oldApp.token}`);
    expect(list.body.data[0].offerExpiresAt).toBeNull();

    await cancelQuietly(orderId);
  });

  it("an accepted offer never expires", async () => {
    const adminToken = await getSuperAdminToken();
    const shop = await createShop(adminToken, 80);
    const driver = await setupVerifiedDriver(adminToken, { latitude: shop.origin.lat, longitude: shop.origin.lng });
    await declareAcceptSupport(driver);

    const { orderId } = await readyOrder(shop);
    await request(app).post(`/api/driver/orders/${orderId}/accept`).set("Authorization", `Bearer ${driver.token}`).expect(200);
    // Back-date the assignment and the acceptance together (the acceptance must postdate it).
    const fiveMinAgo = new Date(Date.now() - 5 * 60_000);
    await prisma.salesOrder.update({ where: { id: orderId }, data: { assignedAt: fiveMinAgo } });
    await prisma.auditLog.updateMany({
      where: { entityId: orderId, action: "ORDER_DRIVER_ACCEPT" },
      data: { createdAt: new Date(fiveMinAgo.getTime() + 20_000) },
    });

    await expireUnacceptedOffers();
    expect((await orderRow(orderId)).assignedDriverId).toBe(driver.driverId);
    const list = await request(app).get("/api/driver/orders").set("Authorization", `Bearer ${driver.token}`);
    expect(list.body.data[0].offerExpiresAt).toBeNull();

    await cancelQuietly(orderId);
  });

  it("an expired OWN_DRIVER offer goes back to the shop, never to another driver", async () => {
    const adminToken = await getSuperAdminToken();
    const shop = await createShop(adminToken, 120);
    const own = await setupVerifiedDriver(adminToken, { latitude: shop.origin.lat, longitude: shop.origin.lng });
    await declareAcceptSupport(own);

    const { orderId, assignedDriverId } = await readyOrder(shop);
    expect(assignedDriverId).toBe(own.driverId);
    // As if the shop had sent it with its own driver.
    await prisma.salesOrder.update({ where: { id: orderId }, data: { driverDispatchMode: "OWN_DRIVER" } });
    await setupVerifiedDriver(adminToken, { latitude: shop.origin.lat, longitude: shop.origin.lng });

    await ageAssignment(orderId, 120);
    await expireUnacceptedOffers();

    const row = await orderRow(orderId);
    expect(row.assignedDriverId).toBeNull();
    expect(row.status).toBe("READY");
    // Shop alerted to pick again (notifyStaffOwnDriverNeeded writes this audit row).
    await expect
      .poll(async () =>
        prisma.auditLog.count({ where: { entityId: orderId, action: "ORDER_AUTOASSIGN_FAILED" } }),
      )
      .toBeGreaterThan(0);

    await cancelQuietly(orderId);
  });

  it("3 missed offers in 30 minutes (expired or auto-declined) switch the driver offline; manual declines don't count", async () => {
    const adminToken = await getSuperAdminToken();
    const shop = await createShop(adminToken, 160);
    const driver = await setupVerifiedDriver(adminToken, { latitude: shop.origin.lat, longitude: shop.origin.lng });
    await declareAcceptSupport(driver);
    const orders: string[] = [];

    // 1: the app's countdown ran out.
    const one = await readyOrder(shop);
    orders.push(one.orderId);
    expect(one.assignedDriverId).toBe(driver.driverId);
    await request(app)
      .post(`/api/driver/orders/${one.orderId}/decline`)
      .set("Authorization", `Bearer ${driver.token}`)
      .send({ reason: "TIMEOUT" })
      .expect(200);
    expect(await countMissedOffers(driver.driverId)).toBe(1);

    // A manual decline: not a miss.
    const two = await readyOrder(shop);
    orders.push(two.orderId);
    expect(two.assignedDriverId).toBe(driver.driverId);
    await request(app).post(`/api/driver/orders/${two.orderId}/decline`).set("Authorization", `Bearer ${driver.token}`).expect(200);
    expect(await countMissedOffers(driver.driverId)).toBe(1);
    expect(await isOnline(driver.driverId)).toBe(true);

    // 2: expired on the server.
    const three = await readyOrder(shop);
    orders.push(three.orderId);
    expect(three.assignedDriverId).toBe(driver.driverId);
    await ageAssignment(three.orderId, 120);
    await expireUnacceptedOffers();
    expect((await orderRow(three.orderId)).assignedDriverId).toBeNull();
    expect(await countMissedOffers(driver.driverId)).toBe(2);
    expect(await isOnline(driver.driverId)).toBe(true);

    // 3: countdown again — now they're switched offline.
    const four = await readyOrder(shop);
    orders.push(four.orderId);
    expect(four.assignedDriverId).toBe(driver.driverId);
    await request(app)
      .post(`/api/driver/orders/${four.orderId}/decline`)
      .set("Authorization", `Bearer ${driver.token}`)
      .send({ reason: "TIMEOUT" })
      .expect(200);
    expect(await isOnline(driver.driverId)).toBe(false);

    // Coming back online starts a fresh count.
    await request(app)
      .patch("/api/driver/availability")
      .set("Authorization", `Bearer ${driver.token}`)
      .send({ isAvailableForAssignment: true })
      .expect(200);
    expect(await countMissedOffers(driver.driverId)).toBe(0);

    await cancelQuietly(...orders);
    await prisma.driver.update({ where: { id: driver.driverId }, data: { isAvailableForAssignment: false } });
  });
});

describe("suspending an assigned driver", () => {
  it("reassigns an accepted order before pickup and keeps the suspended driver offline", async () => {
    const adminToken = await getSuperAdminToken();
    const shop = await createShop(adminToken, 360);
    const driver = await setupVerifiedDriver(adminToken, { latitude: shop.origin.lat, longitude: shop.origin.lng });
    const { orderId, assignedDriverId } = await readyOrder(shop);
    expect(assignedDriverId).toBe(driver.driverId);
    await request(app).post(`/api/driver/orders/${orderId}/accept`).set("Authorization", `Bearer ${driver.token}`).expect(200);

    const replacement = await setupVerifiedDriver(adminToken, { latitude: shop.origin.lat, longitude: shop.origin.lng });
    await request(app).patch(`/api/platform/drivers/${driver.driverId}/suspend`).set("Authorization", `Bearer ${adminToken}`).expect(200);

    expect(await orderRow(orderId)).toMatchObject({ status: "READY", assignedDriverId: replacement.driverId });
    expect(await isOnline(driver.driverId)).toBe(false);
    await request(app).post(`/api/driver/orders/${orderId}/pickup`).set("Authorization", `Bearer ${driver.token}`).expect(403);
    await request(app).post(`/api/driver/orders/${orderId}/accept`).set("Authorization", `Bearer ${replacement.token}`).expect(200);
  });

  it("alerts the shop about orders already picked up, and the shop can still deliver or cancel them", async () => {
    const adminToken = await getSuperAdminToken();
    const shop = await createShop(adminToken, 200);
    const driver = await setupVerifiedDriver(adminToken, { latitude: shop.origin.lat, longitude: shop.origin.lng });

    const { orderId, assignedDriverId } = await readyOrder(shop);
    expect(assignedDriverId).toBe(driver.driverId);
    await request(app).post(`/api/driver/orders/${orderId}/pickup`).set("Authorization", `Bearer ${driver.token}`).expect(200);

    await request(app).patch(`/api/platform/drivers/${driver.driverId}/suspend`).set("Authorization", `Bearer ${adminToken}`).expect(200);

    // Still theirs (the goods are with them), but the shop has been told.
    expect((await orderRow(orderId)).status).toBe("OUT_FOR_DELIVERY");
    const alert = await prisma.notificationLog.findFirst({
      where: { organizationId: shop.organizationId, title: "Driver suspended mid-delivery" },
    });
    expect(alert?.body).toContain("mark the order delivered");
    // The driver's app is locked out.
    await request(app).get("/api/driver/orders").set("Authorization", `Bearer ${driver.token}`).expect(403);

    // The shop finishes it by hand.
    const deliver = await request(app)
      .post(`/api/sales-orders/${orderId}/deliver`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("x-organization-id", shop.organizationId);
    expect(deliver.status).toBe(200);
    expect((await orderRow(orderId)).status).toBe("DELIVERED");
  });

  it("a picked-up order of a suspended driver can be cancelled by the shop", async () => {
    const adminToken = await getSuperAdminToken();
    const shop = await createShop(adminToken, 240);
    const driver = await setupVerifiedDriver(adminToken, { latitude: shop.origin.lat, longitude: shop.origin.lng });

    const { orderId } = await readyOrder(shop);
    await request(app).post(`/api/driver/orders/${orderId}/pickup`).set("Authorization", `Bearer ${driver.token}`).expect(200);
    await request(app).patch(`/api/platform/drivers/${driver.driverId}/suspend`).set("Authorization", `Bearer ${adminToken}`).expect(200);

    const cancel = await request(app)
      .post(`/api/sales-orders/${orderId}/cancel`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("x-organization-id", shop.organizationId);
    expect(cancel.status).toBe(200);
    expect((await orderRow(orderId)).status).toBe("CANCELLED");
  });
});
