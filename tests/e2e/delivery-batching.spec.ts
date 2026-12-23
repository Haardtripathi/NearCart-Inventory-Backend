/**
 * Delivery batching end to end (modules/dispatch), through the real HTTP API and database:
 * bridged NearCart orders → shop confirms → mark-ready → dispatcher → driver endpoints.
 */
import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";

import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/config/prisma";
import { apiRateLimiter } from "../../src/middlewares/rateLimit.middleware";
import { getSuperAdminToken } from "../helpers/auth";
import { confirmSalesOrder, createOrgWithGeoBranch, createTestVariant, markSalesOrderReady } from "../helpers/catalog";
import { setDriverAvailability, setupVerifiedDriver } from "../helpers/driver";
import { runDispatch } from "../../src/modules/dispatch/dispatch.service";
import { offsetCoords, type LatLng } from "../helpers/geo";
import { uniqueSuffix } from "../helpers/ids";

// Pune — dedicated to this file (see driver-auto-assignment.spec.ts for why every geo spec gets
// its own far-apart city). Each test below shifts 40 km further east so tests in this file can't
// see each other's drivers either (DRIVER_MATCH_RADIUS_KM).
const CITY = { lat: 18.5204, lng: 73.8567 };
const INTERNAL_TOKEN = process.env.MARKETPLACE_INTERNAL_TOKEN!;
let area = 0;
function nextArea(): LatLng {
  area += 1;
  return offsetCoords(CITY, { north: 0, east: area * 40 });
}

interface Shop {
  token: string;
  organizationId: string;
  branchId: string;
  productId: string;
}

async function createShop(at: LatLng): Promise<Shop> {
  const token = await getSuperAdminToken();
  const { organizationId, branchId } = await createOrgWithGeoBranch(token, { latitude: at.lat, longitude: at.lng });
  const { productId } = await createTestVariant(token, organizationId);
  return { token, organizationId, branchId, productId };
}

async function pushOrder(
  shop: Shop,
  opts: { drop: LatLng; phone: string; groupId?: string; combined?: boolean; speed?: "STANDARD" | "SAVER" },
): Promise<string> {
  const externalOrderId = `nc-batch-${uniqueSuffix()}`;
  const response = await request(app)
    .post(`/api/internal/marketplace/organizations/${shop.organizationId}/sales-orders`)
    .set("x-internal-service-token", INTERNAL_TOKEN)
    .send({
      branchId: shop.branchId,
      externalOrderId,
      externalOrderNumber: `NC-${externalOrderId}`,
      customer: { name: "Batch Customer", phone: opts.phone, addressLine: "1 Batch Road", latitude: opts.drop.lat, longitude: opts.drop.lng },
      items: [{ inventoryProductId: shop.productId, inventoryVariantId: null, quantity: 1, unitPrice: 50 }],
      notes: null,
      payment: { method: "COD", status: "PENDING", itemTotal: 50, deliveryFee: 30, discountTotal: 0, amountPayable: 80, currency: "INR" },
      delivery: { checkoutGroupId: opts.groupId ?? null, combinedDelivery: opts.combined ?? false, deliverySpeed: opts.speed ?? "STANDARD" },
    });
  expect(response.status).toBe(201);
  const orderId = response.body.data.salesOrderId as string;
  await confirmSalesOrder(shop.token, shop.organizationId, orderId);
  return orderId;
}

function phone() {
  return `9${Math.floor(100000000 + Math.random() * 899999999)}`;
}

async function orderRow(id: string) {
  return prisma.salesOrder.findUniqueOrThrow({ where: { id } });
}

async function orderDetail(shop: Shop, id: string) {
  const response = await request(app)
    .get(`/api/sales-orders/${id}`)
    .set("Authorization", `Bearer ${shop.token}`)
    .set("x-organization-id", shop.organizationId);
  expect(response.status).toBe(200);
  return response.body.data;
}

describe("delivery batching", () => {
  beforeEach(async () => {
    // Independent scenarios share Supertest's loopback IP and would otherwise pool their budgets.
    if ("resetKey" in apiRateLimiter) {
      await apiRateLimiter.resetKey("127.0.0.1");
      await apiRateLimiter.resetKey("::ffff:127.0.0.1");
    }
  });
  it("persists a 24-order rush without exceeding vehicle capacity and assigns more when a driver comes online", async () => {
    const origin = nextArea();
    const shops = [await createShop(origin), await createShop(offsetCoords(origin, { north: 0.2, east: 0 }))];
    const token = shops[0]!.token;
    const drivers = [];
    for (const [vehicleType, capacity] of [["cycle", 2], ["bike", 3], ["van", 4]] as const) {
      const driver = await setupVerifiedDriver(token, { latitude: origin.lat, longitude: origin.lng, available: false });
      await prisma.driver.update({ where: { id: driver.driverId }, data: { vehicleType } });
      drivers.push({ ...driver, capacity });
    }
    const ids: string[] = [];
    for (let index = 0; index < 24; index++) {
      const shop = shops[index % shops.length]!;
      const drop = offsetCoords(origin, { north: index % 3 === 0 ? -2 : 2, east: index * 0.01 });
      const id = await pushOrder(shop, { drop, phone: phone(), speed: "SAVER" });
      await markSalesOrderReady(shop.token, shop.organizationId, id);
      ids.push(id);
    }
    await prisma.salesOrder.updateMany({ where: { id: { in: ids } }, data: { readyAt: new Date(Date.now() - 20 * 60_000) } });
    const load = () => prisma.salesOrder.findMany({ where: { id: { in: ids } }, select: { id: true, status: true, assignedDriverId: true, deliveryTripId: true } });
    const assigned = (rows: Awaited<ReturnType<typeof load>>) => rows.filter((row) => row.assignedDriverId !== null);
    const check = async (online: typeof drivers) => {
      const rows = await load();
      expect(rows).toHaveLength(24);
      expect(rows.every((row) => row.status === "READY")).toBe(true);
      expect(assigned(rows).every((row) => online.some((driver) => driver.driverId === row.assignedDriverId))).toBe(true);
      for (const driver of online) {
        const orders = rows.filter((row) => row.assignedDriverId === driver.driverId);
        expect(orders.length).toBeLessThanOrEqual(driver.capacity);
        expect(new Set(orders.map((row) => row.deliveryTripId)).size).toBeLessThanOrEqual(1);
        expect(orders.every((row) => row.deliveryTripId !== null)).toBe(true);
      }
      return rows;
    };
    await setDriverAvailability(drivers[0]!.token, true);
    await setDriverAvailability(drivers[1]!.token, true);
    await runDispatch("test-mixed-capacity-rush");
    const first = await check(drivers.slice(0, 2));
    expect(assigned(first).length).toBeGreaterThan(0);
    expect(first.some((row) => row.assignedDriverId === null)).toBe(true);

    await setDriverAvailability(drivers[2]!.token, true);
    await runDispatch("test-capacity-freed");
    const second = await check(drivers);
    expect(assigned(second).length).toBeGreaterThan(assigned(first).length);
    for (const row of assigned(first)) {
      expect(second.find(({ id }) => id === row.id)).toEqual(row);
    }
  }, 45_000);

  it("a combined two-shop basket waits for both shops, then rides with ONE driver on one trip", async () => {
    const origin = nextArea();
    const shopA = await createShop(origin);
    const shopB = await createShop(offsetCoords(origin, { north: 0.4, east: 0 }));
    const drop = offsetCoords(origin, { north: 2.5, east: 0 });
    const groupId = `grp-${uniqueSuffix()}`;
    const customerPhone = phone();

    const orderA = await pushOrder(shopA, { drop, phone: customerPhone, groupId, combined: true });
    const orderB = await pushOrder(shopB, { drop, phone: customerPhone, groupId, combined: true });

    const near = offsetCoords(origin, { north: -0.5, east: 0 });
    const driver1 = await setupVerifiedDriver(shopA.token, { latitude: near.lat, longitude: near.lng });
    const far = offsetCoords(origin, { north: -1.5, east: 0 });
    await setupVerifiedDriver(shopA.token, { latitude: far.lat, longitude: far.lng });

    // Shop A is packed first: held for shop B, not "no driver".
    const readyA = await markSalesOrderReady(shopA.token, shopA.organizationId, orderA);
    expect(readyA.assignedDriverId).toBeNull();
    const detailA = await orderDetail(shopA, orderA);
    expect(detailA.dispatchHold?.reason).toBe("WAITING_FOR_BASKET_SHOPS");
    expect(detailA.combinedDelivery).toBe(true);

    // The shop cannot take the order to its own driver — the customer paid for one shared trip.
    const ownDriver = await request(app)
      .patch(`/api/sales-orders/${orderB}/mark-ready`)
      .set("Authorization", `Bearer ${shopB.token}`)
      .set("x-organization-id", shopB.organizationId)
      .send({ dispatchMode: "OWN_DRIVER", driverId: driver1.driverId });
    expect(ownDriver.status).toBe(400);
    expect(ownDriver.body.message).toMatch(/delivered together/i);

    // Shop B packed: both go together to the nearest driver.
    await markSalesOrderReady(shopB.token, shopB.organizationId, orderB);
    const [a, b] = await Promise.all([orderRow(orderA), orderRow(orderB)]);
    expect(a.assignedDriverId).toBe(driver1.driverId);
    expect(b.assignedDriverId).toBe(driver1.driverId);
    expect(a.deliveryTripId).not.toBeNull();
    expect(a.deliveryTripId).toBe(b.deliveryTripId);

    // Driver sees one trip: pickup, pickup, one drop — in a sensible order.
    const trip = await request(app).get("/api/driver/orders/trip").set("Authorization", `Bearer ${driver1.token}`);
    expect(trip.status).toBe(200);
    const kinds = trip.body.data.stops.map((stop: { kind: string }) => stop.kind);
    expect(kinds).toEqual(["PICKUP", "PICKUP", "DROP"]);
    expect(trip.body.data.stops[2].orderIds.sort()).toEqual([orderA, orderB].sort());
    expect(trip.body.data.stops[2].amountToCollect).toBe(160);

    // Per-trip pay: cheaper than two separate trips, dearer than the dearest one; split exactly.
    const fare = trip.body.data.driverFare as number;
    const standalone = [Number(a.estimatedDistanceKm), Number(b.estimatedDistanceKm)].map((km) => Math.min(Math.max(20 + 8 * km, 20), 150));
    expect(fare).toBeLessThan(standalone[0]! + standalone[1]!);
    expect(fare).toBeGreaterThanOrEqual(Math.max(...standalone) - 0.01);
    expect(Number(a.driverDeliveryFee) + Number(b.driverDeliveryFee)).toBeCloseTo(fare, 2);

    const list = await request(app).get("/api/driver/orders").set("Authorization", `Bearer ${driver1.token}`);
    expect(list.body.data).toHaveLength(2);
    expect(list.body.data[0].tripStopIndex).toBe(0);
  });

  it.each(["approaching", "collected", "collected with a detour", "completed"] as const)(
    "releases a basket after its hold and dispatches the late Saver sibling with the first order %s",
    async (stage) => {
      const origin = nextArea();
      const shopA = await createShop(origin);
      const hasDetour = stage === "collected with a detour";
      const pickupB = offsetCoords(origin, { north: hasDetour ? -4 : 0.4, east: 0 });
      const shopB = await createShop(pickupB);
      const drop = offsetCoords(origin, { north: 2.5, east: 0 });
      const basket = { drop, phone: phone(), groupId: `grp-${uniqueSuffix()}`, combined: true, speed: "SAVER" as const };
      const first = await pushOrder(shopA, basket);
      const late = await pushOrder(shopB, basket);
      const near = offsetCoords(origin, { north: -0.5, east: 0 });
      const driver = await setupVerifiedDriver(shopA.token, { latitude: near.lat, longitude: near.lng });

      await markSalesOrderReady(shopA.token, shopA.organizationId, first);
      expect((await orderDetail(shopA, first)).dispatchHold?.reason).toBe("WAITING_FOR_BASKET_SHOPS");
      const maxHoldMinutes = env.DISPATCH_HOLD_MINUTES + env.DISPATCH_RUSH_EXTRA_HOLD_MINUTES;
      await prisma.salesOrder.update({
        where: { id: first },
        data: { readyAt: new Date(Date.now() - maxHoldMinutes * 60_000) },
      });
      await runDispatch("late-basket-test", { orderIds: [first] });
      const original = await orderRow(first);
      expect(original.assignedDriverId).toBe(driver.driverId);
      expect(original.deliveryTripId).toBeTruthy();
      const waiting = await orderRow(late);
      expect(waiting.assignedDriverId).toBeNull();

      const auth = { Authorization: `Bearer ${driver.token}` };
      if (stage !== "approaching") {
        expect((await request(app).post(`/api/driver/orders/${first}/pickup`).set(auth)).status).toBe(200);
      }
      if (stage === "completed") {
        expect((await request(app).post(`/api/driver/orders/${first}/deliver`).set(auth)).status).toBe(200);
      }
      await markSalesOrderReady(shopB.token, shopB.organizationId, late);
      let eligible = driver;
      if (hasDetour) {
        expect((await orderRow(late)).assignedDriverId).toBeNull();
        expect((await orderDetail(shopB, late)).dispatchHold).toBeNull();
        eligible = await setupVerifiedDriver(shopB.token, { latitude: pickupB.lat, longitude: pickupB.lng });
        await runDispatch("late-basket-alternative", { orderIds: [late] });
      }
      const sibling = await orderRow(late);
      expect(sibling.assignedDriverId).toBe(eligible.driverId);
      expect(sibling.deliveryTripId).toBeTruthy();
      if (stage === "approaching" || stage === "collected") {
        expect(sibling.deliveryTripId).toBe(original.deliveryTripId);
      } else {
        expect(sibling.deliveryTripId).not.toBe(original.deliveryTripId);
      }
      expect(sibling.total.toString()).toBe(waiting.total.toString());
      expect((await orderRow(first)).deliveryTripId).toBe(original.deliveryTripId);
    },
  );

  it("declining one stop of an untouched trip hands the WHOLE basket to one other driver", async () => {
    const origin = nextArea();
    const shopA = await createShop(origin);
    const shopB = await createShop(offsetCoords(origin, { north: 0.3, east: 0.1 }));
    const drop = offsetCoords(origin, { north: 2, east: 0 });
    const groupId = `grp-${uniqueSuffix()}`;
    const customerPhone = phone();
    const orderA = await pushOrder(shopA, { drop, phone: customerPhone, groupId, combined: true });
    const orderB = await pushOrder(shopB, { drop, phone: customerPhone, groupId, combined: true });

    const p1 = offsetCoords(origin, { north: -0.3, east: 0 });
    const p2 = offsetCoords(origin, { north: -2, east: 0 });
    const first = await setupVerifiedDriver(shopA.token, { latitude: p1.lat, longitude: p1.lng });
    const second = await setupVerifiedDriver(shopA.token, { latitude: p2.lat, longitude: p2.lng });

    await markSalesOrderReady(shopA.token, shopA.organizationId, orderA);
    await markSalesOrderReady(shopB.token, shopB.organizationId, orderB);
    expect((await orderRow(orderA)).assignedDriverId).toBe(first.driverId);
    const oldTrip = (await orderRow(orderA)).deliveryTripId;

    const decline = await request(app)
      .post(`/api/driver/orders/${orderA}/decline`)
      .set("Authorization", `Bearer ${first.token}`);
    expect(decline.status).toBe(200);

    const [a, b] = await Promise.all([orderRow(orderA), orderRow(orderB)]);
    expect(a.assignedDriverId).toBe(second.driverId);
    expect(b.assignedDriverId).toBe(second.driverId);
    expect(a.deliveryTripId).toBe(b.deliveryTripId);
    expect(a.deliveryTripId).not.toBe(oldTrip);
    const closed = await prisma.deliveryTrip.findUniqueOrThrow({ where: { id: oldTrip! } });
    expect(closed.status).toBe("CANCELLED");
  });

  it("a manager replaces the driver of an untouched trip: the WHOLE basket moves, never to a shop's own driver", async () => {
    const origin = nextArea();
    const shopA = await createShop(origin);
    const shopB = await createShop(offsetCoords(origin, { north: 0.3, east: 0 }));
    const drop = offsetCoords(origin, { north: 2, east: 0 });
    const groupId = `grp-${uniqueSuffix()}`;
    const customerPhone = phone();
    const orderA = await pushOrder(shopA, { drop, phone: customerPhone, groupId, combined: true });
    const orderB = await pushOrder(shopB, { drop, phone: customerPhone, groupId, combined: true });
    const silent = await setupVerifiedDriver(shopA.token, { latitude: origin.lat, longitude: origin.lng });
    const spot = offsetCoords(origin, { north: -1, east: 0 });
    const next = await setupVerifiedDriver(shopA.token, { latitude: spot.lat, longitude: spot.lng });
    await markSalesOrderReady(shopA.token, shopA.organizationId, orderA);
    await markSalesOrderReady(shopB.token, shopB.organizationId, orderB);
    const firstTrip = (await orderRow(orderA)).deliveryTripId!;
    expect((await orderRow(orderB)).assignedDriverId).toBe(silent.driverId);

    const replace = (shop: Shop, id: string, body: object) => request(app).post(`/api/sales-orders/${id}/replace-driver`)
      .set("Authorization", `Bearer ${shop.token}`).set("x-organization-id", shop.organizationId).send(body);
    const shown = (await orderDetail(shopA, orderA)).driverReplacement;
    expect(shown).toMatchObject({ expectedDriverId: silent.driverId, poolOnly: true });

    const own = await setupVerifiedDriver(shopA.token, { latitude: spot.lat, longitude: spot.lng });
    await prisma.driver.update({ where: { id: own.driverId }, data: { shopBranchId: shopA.branchId } });
    expect((await replace(shopA, orderA, { ...shown, dispatchMode: "OWN_DRIVER", driverId: own.driverId })).status).toBe(400);
    expect((await orderRow(orderA)).assignedDriverId).toBe(silent.driverId);

    // Both shops ask at the same moment: one basket, one new driver.
    const shownB = (await orderDetail(shopB, orderB)).driverReplacement;
    const answers = await Promise.all([replace(shopA, orderA, shown), replace(shopB, orderB, shownB)]);
    expect(answers.map((answer) => answer.status).filter((status) => status !== 200 && status !== 409)).toEqual([]);
    const [a, b] = await Promise.all([orderRow(orderA), orderRow(orderB)]);
    expect([a.assignedDriverId, b.assignedDriverId]).toEqual([next.driverId, next.driverId]);
    expect(a.deliveryTripId).toBe(b.deliveryTripId);
    expect(a.deliveryTripId).not.toBe(firstTrip);
    expect((await prisma.deliveryTrip.findUniqueOrThrow({ where: { id: firstTrip } })).status).toBe("CANCELLED");

    // Once anything is collected, nobody can take the rest away.
    const before = (await orderDetail(shopA, orderA)).driverReplacement;
    const asDriver = (path: string) => request(app).post(`/api/driver/orders/${orderB}/${path}`).set("Authorization", `Bearer ${next.token}`);
    for (const step of ["accept", "arrived", "pickup"]) expect((await asDriver(step)).status).toBe(200);
    expect((await orderDetail(shopA, orderA)).driverReplacement).toBeNull();
    expect((await replace(shopA, orderA, before)).status).toBe(409);
    expect((await orderRow(orderA)).assignedDriverId).toBe(next.driverId);
  });

  it("two SAVER customers of one shop going the same way share a driver; STANDARD ones never do", async () => {
    const origin = nextArea();
    const shop = await createShop(origin);
    const d1 = offsetCoords(origin, { north: 0.2, east: 0 });
    const d2 = offsetCoords(origin, { north: 0.3, east: 0 });
    const driverA = await setupVerifiedDriver(shop.token, { latitude: d1.lat, longitude: d1.lng });
    const driverB = await setupVerifiedDriver(shop.token, { latitude: d2.lat, longitude: d2.lng });

    const saver1 = await pushOrder(shop, { drop: offsetCoords(origin, { north: 2, east: 0 }), phone: phone(), speed: "SAVER" });
    const saver2 = await pushOrder(shop, { drop: offsetCoords(origin, { north: 2.4, east: 0.3 }), phone: phone(), speed: "SAVER" });

    await markSalesOrderReady(shop.token, shop.organizationId, saver1);
    expect((await orderRow(saver1)).assignedDriverId).toBeNull();
    expect((await orderDetail(shop, saver1)).dispatchHold?.reason).toBe("WAITING_FOR_SAVER_PARTNER");

    await markSalesOrderReady(shop.token, shop.organizationId, saver2);
    const [s1, s2] = await Promise.all([orderRow(saver1), orderRow(saver2)]);
    expect(s1.assignedDriverId).not.toBeNull();
    expect(s1.assignedDriverId).toBe(s2.assignedDriverId);
    expect(s1.deliveryTripId).toBe(s2.deliveryTripId);

    // Two STANDARD customers of the same shop, same direction: separate drivers.
    const busyDriver = s1.assignedDriverId!;
    const idleDriver = busyDriver === driverA.driverId ? driverB : driverA;
    const extra = offsetCoords(origin, { north: 0.25, east: 0.05 });
    const third = await setupVerifiedDriver(shop.token, { latitude: extra.lat, longitude: extra.lng });
    const std1 = await pushOrder(shop, { drop: offsetCoords(origin, { north: 2, east: 0 }), phone: phone() });
    const std2 = await pushOrder(shop, { drop: offsetCoords(origin, { north: 2.2, east: 0 }), phone: phone() });
    await markSalesOrderReady(shop.token, shop.organizationId, std1);
    await markSalesOrderReady(shop.token, shop.organizationId, std2);
    const [t1, t2] = await Promise.all([orderRow(std1), orderRow(std2)]);
    expect(new Set([t1.assignedDriverId, t2.assignedDriverId])).toEqual(new Set([idleDriver.driverId, third.driverId]));
  });

  it.each(["STANDARD", "SAVER"] as const)(
    "preserves the first Standard trip when a second customer's %s order cannot join",
    async (speed) => {
      const origin = nextArea();
      const shop = await createShop(origin);
      const near = offsetCoords(origin, { north: -0.2, east: 0 });
      const driver = await setupVerifiedDriver(shop.token, { latitude: near.lat, longitude: near.lng });
      const drop = offsetCoords(origin, { north: 2.5, east: 0 });
      const first = await pushOrder(shop, { drop, phone: phone() });
      await markSalesOrderReady(shop.token, shop.organizationId, first);
      const firstTrip = await orderRow(first);
      expect(firstTrip.assignedDriverId).toBe(driver.driverId);
      expect(firstTrip.deliveryTripId).toBeTruthy();
      const auth = { Authorization: `Bearer ${driver.token}` };
      expect((await request(app).post(`/api/driver/orders/${first}/accept`).set(auth)).status).toBe(200);

      let secondShop = shop;
      if (speed === "SAVER") {
        secondShop = await createShop(offsetCoords(origin, { north: 0, east: 2 }));
        expect((await request(app).post(`/api/driver/orders/${first}/pickup`).set(auth)).status).toBe(200);
      }
      const before = await request(app).get("/api/driver/orders/trip").set(auth);
      expect(before.status).toBe(200);
      const second = await pushOrder(secondShop, { drop, phone: phone(), speed });
      await markSalesOrderReady(secondShop.token, secondShop.organizationId, second);
      expect(await orderRow(second)).toMatchObject({ status: "READY", assignedDriverId: null, deliveryTripId: null });
      expect((await orderRow(first)).deliveryTripId).toBe(firstTrip.deliveryTripId);
      const after = await request(app).get("/api/driver/orders/trip").set(auth);
      expect(after.status).toBe(200);
      expect(after.body.data.stops).toEqual(before.body.data.stops);
    },
  );

  it("an order that left a shared trip pays a hand-picked driver the full single-order fare", async () => {
    const origin = nextArea();
    const shop = await createShop(origin);
    const near = offsetCoords(origin, { north: 0.2, east: 0 });
    const first = await setupVerifiedDriver(shop.token, { latitude: near.lat, longitude: near.lng });
    const saver1 = await pushOrder(shop, { drop: offsetCoords(origin, { north: 2, east: 0 }), phone: phone(), speed: "SAVER" });
    const saver2 = await pushOrder(shop, { drop: offsetCoords(origin, { north: 2.4, east: 0 }), phone: phone(), speed: "SAVER" });

    await markSalesOrderReady(shop.token, shop.organizationId, saver1);
    await markSalesOrderReady(shop.token, shop.organizationId, saver2);
    const shared = await orderRow(saver1);
    expect(shared.assignedDriverId).toBe(first.driverId);
    expect(Number(shared.driverDeliveryFee)).toBeLessThan(30); // its part of one shared fare

    const decline = await request(app).post(`/api/driver/orders/${saver1}/decline`).set("Authorization", `Bearer ${first.token}`);
    expect(decline.status).toBe(200);
    expect(await orderRow(saver1)).toMatchObject({ assignedDriverId: null, deliveryTripId: null });

    // Comes online between two dispatcher runs, so staff get to pick them by hand.
    const second = await setupVerifiedDriver(shop.token, { latitude: near.lat, longitude: near.lng, available: false });
    await prisma.driver.update({ where: { id: second.driverId }, data: { isAvailableForAssignment: true, lastLocationAt: new Date() } });
    const picked = await request(app)
      .post(`/api/sales-orders/${saver1}/assign-driver`)
      .set("Authorization", `Bearer ${shop.token}`)
      .set("x-organization-id", shop.organizationId)
      .send({ driverId: second.driverId });
    expect(picked.status).toBe(200);
    expect(Number((await orderRow(saver1)).driverDeliveryFee)).toBeCloseTo(36, 0); // 20 + 8 x 2 km
  });

  it("an order waiting because every driver was busy is assigned as soon as a driver delivers", async () => {
    const origin = nextArea();
    const shop = await createShop(origin);
    const at = offsetCoords(origin, { north: 0.2, east: 0 });
    const driver = await setupVerifiedDriver(shop.token, { latitude: at.lat, longitude: at.lng });

    const first = await pushOrder(shop, { drop: offsetCoords(origin, { north: 2, east: 0 }), phone: phone() });
    const second = await pushOrder(shop, { drop: offsetCoords(origin, { north: -2, east: 0 }), phone: phone() });
    await markSalesOrderReady(shop.token, shop.organizationId, first);
    await markSalesOrderReady(shop.token, shop.organizationId, second);
    expect((await orderRow(first)).assignedDriverId).toBe(driver.driverId);
    expect((await orderRow(second)).assignedDriverId).toBeNull();

    const auth = { Authorization: `Bearer ${driver.token}` };
    expect((await request(app).post(`/api/driver/orders/${first}/pickup`).set(auth)).status).toBe(200);
    expect((await request(app).post(`/api/driver/orders/${first}/deliver`).set(auth)).status).toBe(200);

    // Trip closes and the waiting order is picked up by the now-free driver (fire-and-forget,
    // so poll briefly).
    let assigned: string | null = null;
    for (let attempt = 0; attempt < 40 && !assigned; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      assigned = (await orderRow(second)).assignedDriverId;
    }
    expect(assigned).toBe(driver.driverId);
    const firstTrip = (await orderRow(first)).deliveryTripId!;
    expect((await prisma.deliveryTrip.findUniqueOrThrow({ where: { id: firstTrip } })).status).toBe("COMPLETED");
  });

  it("a shop cancelling an assigned order closes that driver's trip and frees the driver", async () => {
    const origin = nextArea();
    const shop = await createShop(origin);
    const at = offsetCoords(origin, { north: 0.2, east: 0 });
    await setupVerifiedDriver(shop.token, { latitude: at.lat, longitude: at.lng });
    const orderId = await pushOrder(shop, { drop: offsetCoords(origin, { north: 2, east: 0 }), phone: phone() });
    await markSalesOrderReady(shop.token, shop.organizationId, orderId);
    const tripId = (await orderRow(orderId)).deliveryTripId!;
    expect(tripId).toBeTruthy();

    const cancel = await request(app)
      .post(`/api/sales-orders/${orderId}/cancel`)
      .set("Authorization", `Bearer ${shop.token}`)
      .set("x-organization-id", shop.organizationId);
    expect(cancel.status).toBe(200);

    let status = "ACTIVE";
    for (let attempt = 0; attempt < 40 && status === "ACTIVE"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      status = (await prisma.deliveryTrip.findUniqueOrThrow({ where: { id: tripId } })).status;
    }
    expect(status).toBe("CANCELLED");
  });
});
