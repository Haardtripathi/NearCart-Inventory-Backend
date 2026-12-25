/** What goes wrong between the shop and the customer, and who hears about it. */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/config/prisma";
import { remindUnpackedOrders } from "../../src/jobs/order-confirmation-sweep";
import { sweepStaleDriverAssignments } from "../../src/modules/driver-orders/driver-orders.service";
import { sweepLateDeliveries } from "../../src/modules/driver-orders/driver-road.service";
import * as push from "../../src/services/push-notification.service";
import { getSuperAdminToken } from "../helpers/auth";
import { addMember, areaMaker, asDriver, asShop, confirmedOrder, createShop, FEE, INTERNAL_TOKEN, newDriver, PRICE, readyOrder, row, type OrderOptions } from "../helpers/goods-payment";

const area = areaMaker({ lat: 23.3, lng: 72.1 });
interface OrderEvent { externalOrderId: string; eventType: string; road?: { amountToCollect?: number; minutes?: number; reason?: string } }
const events: OrderEvent[] = [];
const before = env.NEARCART_SERVICE_URL;
env.NEARCART_SERVICE_URL = "http://nearcart.test";
const realFetch = globalThis.fetch;
vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
  if (!String(input).startsWith("http://nearcart.test")) return realFetch(input, init);
  if (String(input).includes("/order-events")) events.push(JSON.parse(String(init?.body)));
  return new Response("{}", { status: 200 });
});
afterAll(() => { vi.unstubAllGlobals(); env.NEARCART_SERVICE_URL = before; });
beforeEach(() => { events.length = 0; });

const told = (externalOrderId: string | null, type: string) => events.filter((event) => event.externalOrderId === externalOrderId && event.eventType === type);
const customerView = async (externalOrderId: string) =>
  (await request(app).get(`/api/internal/marketplace/sales-orders/by-external/${externalOrderId}`).set("x-internal-service-token", INTERNAL_TOKEN)).body.data;
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

async function offered(options: OrderOptions = {}) {
  const shop = await createShop(area());
  const driver = await newDriver(shop);
  const id = await readyOrder(shop, options);
  const d = asDriver(driver);
  await d.accept(id);
  return { shop, driver, id, d, externalOrderId: (await row(id)).externalOrderId! };
}
async function onTheRoad(options: OrderOptions = {}) {
  const trip = await offered(options);
  expect((await trip.d.step(trip.id, "arrived")).status).toBe(200);
  expect((await trip.d.step(trip.id, "pickup")).status).toBe(200);
  return trip;
}

describe("at the customer's door", () => {
  it("rings the customer once with the money to have ready, then lets the driver wait before leaving", async () => {
    const { d, id, externalOrderId } = await onTheRoad();
    expect((await d.step(id, "at-door")).status).toBe(200);
    expect((await d.step(id, "at-door")).status).toBe(200);
    await vi.waitFor(() => expect(told(externalOrderId, "DRIVER_AT_DOOR")).toHaveLength(1));
    expect(told(externalOrderId, "DRIVER_AT_DOOR")[0]!.road).toMatchObject({ amountToCollect: 10 * PRICE + FEE });
    expect((await customerView(externalOrderId)).road).toMatchObject({ atDoorSince: expect.any(String), payByUpi: null });

    const tooSoon = await d.step(id, "could-not-deliver", { reason: "CUSTOMER_UNREACHABLE" });
    expect(tooSoon.status).toBe(400);
    expect(tooSoon.body.message).toMatch(/wait until \d+:\d\d (AM|PM)/);
    await prisma.salesOrder.update({ where: { id }, data: { arrivedForDropAt: minutesAgo(6) } });
    expect((await d.step(id, "could-not-deliver", { reason: "CUSTOMER_UNREACHABLE" })).status).toBe(200);
    expect((await row(id)).status).toBe("RETURNED");
  });

  it("a customer who refuses doesn't have to be waited for, and an order not picked up has no door", async () => {
    const { d, id } = await offered();
    expect((await d.step(id, "at-door")).status).toBe(400);
    await d.step(id, "arrived");
    await d.step(id, "pickup");
    await d.step(id, "at-door");
    expect((await d.step(id, "could-not-deliver", { reason: "CUSTOMER_REFUSED" })).status).toBe(200);
  });

  it("offers UPI at the door only, and remembers how it was paid and how far away 'delivered' was tapped", async () => {
    const { d, id, externalOrderId, shop } = await onTheRoad();
    expect((await d.call("put", "/upi", { upiId: "not a upi" })).status).toBe(400);
    expect((await d.call("put", "/upi", { upiId: " ramesh.k@okhdfcbank " })).body.data.upiId).toBe("ramesh.k@okhdfcbank");
    expect((await customerView(externalOrderId)).road.payByUpi).toBeNull();
    await d.step(id, "at-door");
    expect((await customerView(externalOrderId)).road.payByUpi).toMatchObject({ upiId: "ramesh.k@okhdfcbank", amount: 10 * PRICE + FEE });

    // The customer lives 2 km from the shop; the driver is still at the shop.
    const done = await d.step(id, "deliver", { paidBy: "UPI", latitude: String(shop.at.lat), longitude: String(shop.at.lng) });
    expect(done.status).toBe(200);
    const saved = await row(id);
    expect(saved.customerPaidBy).toBe("UPI");
    expect(saved.deliveredDistanceM).toBeGreaterThan(1900);
    expect(saved.deliveredDistanceM).toBeLessThan(2100);
  });

  it("nonsense in the extra facts never stops a delivery", async () => {
    const { d, id } = await onTheRoad();
    expect((await d.step(id, "deliver", { paidBy: "GOLD", latitude: "north" })).status).toBe(200);
    expect(await row(id)).toMatchObject({ status: "DELIVERED", customerPaidBy: null, deliveredDistanceM: null });
  });
});

describe("the shop needs more time to pack", () => {
  it("gives the customer the new time, at most twice, until the order is ready", async () => {
    const shop = await createShop(area());
    const id = await confirmedOrder(shop);
    const externalOrderId = (await row(id)).externalOrderId!;
    const { token: packer } = await addMember(shop, "STAFF");
    const ask = (minutes: number, token = packer) => asShop(shop, token).call("post", `/sales-orders/${id}/more-time`, { minutes });
    expect((await customerView(externalOrderId)).road).toBeNull();

    expect((await ask(500)).status).toBe(400);
    expect((await ask(20)).status).toBe(200);
    await vi.waitFor(() => expect(told(externalOrderId, "DRIVER_DELAYED")).toHaveLength(1));
    expect(told(externalOrderId, "DRIVER_DELAYED")[0]!.road).toMatchObject({ minutes: 20, reason: "PACKING" });
    expect((await customerView(externalOrderId)).road).toMatchObject({ delay: { minutes: 20, reason: "PACKING" }, late: false, shopClosed: false });

    // No "Is this order packed?" while the time they asked for runs.
    await prisma.salesOrder.update({ where: { id }, data: { confirmedAt: minutesAgo(15.2) } });
    const pushes = vi.spyOn(push, "sendPushToOrgStaff").mockResolvedValue(undefined);
    await remindUnpackedOrders();
    expect(pushes.mock.calls.filter(([organizationId]) => organizationId === shop.organizationId)).toHaveLength(0);
    pushes.mockRestore();

    // The second time counts on from the first promise.
    expect((await ask(10)).body.data.deliveryDelay).toMatchObject({ minutes: 30, times: 2 });
    expect((await ask(10)).status).toBe(400);

    expect((await asShop(shop).call("patch", `/sales-orders/${id}/mark-ready`, {})).status).toBe(200);
    expect((await customerView(externalOrderId)).road.delay).toBeNull();
    expect((await ask(10)).status).toBe(400);
  });
});

describe("running late", () => {
  it("tells the customer and the shop still waiting, once, and keeps the order with the driver", async () => {
    const { d, id, externalOrderId, shop } = await offered();
    expect((await d.call("post", "/delay", { minutes: 20, reason: "RAIN" })).status).toBe(200);
    expect((await d.call("post", "/delay", { minutes: 20, reason: "RAIN" })).status).toBe(200);
    await vi.waitFor(() => expect(told(externalOrderId, "DRIVER_DELAYED")).toHaveLength(1));
    expect(told(externalOrderId, "DRIVER_DELAYED")[0]!.road).toMatchObject({ minutes: 20, reason: "RAIN" });
    await vi.waitFor(async () => expect(await prisma.notificationLog.count({ where: { organizationId: shop.organizationId, type: "DELIVERY_PROBLEM" } })).toBe(1));
    expect((await customerView(externalOrderId)).road.delay).toMatchObject({ minutes: 20, reason: "RAIN" });

    // Longer than an accepted driver normally gets: not a no-show, they said so.
    await prisma.salesOrder.update({ where: { id }, data: { assignedAt: minutesAgo(50) } });
    await prisma.auditLog.updateMany({ where: { entityId: id, action: "ORDER_DRIVER_ACCEPT" }, data: { createdAt: minutesAgo(49) } });
    await sweepStaleDriverAssignments();
    expect((await row(id)).assignedDriverId).not.toBeNull();
    await prisma.salesOrder.update({ where: { id }, data: { deliveryDelay: { reason: "RAIN", minutes: 20, at: minutesAgo(30), until: minutesAgo(10) } } });
    await sweepStaleDriverAssignments();
    expect((await row(id)).assignedDriverId).toBeNull();
  });

  it("is refused when the driver has nothing on the way", async () => {
    const shop = await createShop(area());
    const d = asDriver(await newDriver(shop));
    expect((await d.call("post", "/delay", { minutes: 20, reason: "TRAFFIC" })).status).toBe(400);
  });

  it("an order forgotten on the road warns the shop, then again after half an hour, and no more", async () => {
    const { id, shop, externalOrderId } = await onTheRoad();
    const warnings = () => prisma.notificationLog.count({ where: { organizationId: shop.organizationId, type: "DELIVERY_PROBLEM" } });
    await sweepLateDeliveries();
    expect((await row(id)).lateAlertLevel).toBe(0);
    await prisma.salesOrder.update({ where: { id }, data: { pickedUpAt: minutesAgo(50) } });
    await sweepLateDeliveries();
    await sweepLateDeliveries();
    expect((await row(id)).lateAlertLevel).toBe(1);
    expect((await customerView(externalOrderId)).road.late).toBe(true);
    await prisma.salesOrder.update({ where: { id }, data: { pickedUpAt: minutesAgo(80) } });
    await sweepLateDeliveries();
    await sweepLateDeliveries();
    expect((await row(id)).lateAlertLevel).toBe(2);
    await vi.waitFor(async () => expect(await warnings()).toBe(2));
  });
});

describe("the driver can't get the order at the shop", () => {
  it("not ready: rings the shop and stays with the driver, who may leave", async () => {
    const { d, id, shop } = await offered();
    expect((await d.step(id, "pickup-problem", { reason: "NOT_READY" })).status).toBe(400); // not there yet
    await d.step(id, "arrived");
    expect((await d.step(id, "pickup-problem", { reason: "NOT_READY" })).status).toBe(200);
    expect((await d.step(id, "pickup-problem", { reason: "NOT_READY" })).status).toBe(200);
    await vi.waitFor(async () => expect(await prisma.notificationLog.count({ where: { organizationId: shop.organizationId, type: "DELIVERY_PROBLEM" } })).toBe(1));
    expect((await d.orders())[0]).toMatchObject({ id, pickupProblem: { reason: "NOT_READY" } });
    expect((await d.step(id, "decline", { reason: "SHOP_NOT_READY" })).status).toBe(200);
    expect(await row(id)).toMatchObject({ assignedDriverId: null, pickupProblem: null });
  });

  it("closed: nobody else is sent there until the shop asks, and the customer may cancel at once", async () => {
    const { d, id, shop, externalOrderId, driver } = await offered();
    const other = await newDriver(shop);
    await d.step(id, "arrived");
    expect((await d.step(id, "pickup-problem", { reason: "CLOSED" })).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 300)); // the dispatch that follows
    expect(await row(id)).toMatchObject({ assignedDriverId: null, status: "READY", pickupProblem: { reason: "CLOSED" } });
    await vi.waitFor(() => expect(told(externalOrderId, "PICKUP_FAILED")).toHaveLength(1));
    const view = await customerView(externalOrderId);
    expect(view.road.shopClosed).toBe(true);
    expect(new Date(view.noDriverCancelAt).getTime()).toBeLessThanOrEqual(Date.now());

    // The driver did nothing wrong and may get it again.
    expect((await asShop(shop).call("post", `/sales-orders/${id}/dispatch`, { dispatchMode: "NEARCART" })).status).toBe(200);
    const again = await row(id);
    expect(again.pickupProblem).toBeNull();
    expect([driver.driverId, other.driverId]).toContain(again.assignedDriverId);
  });

  it("a broken bike gives the order back and stops new ones", async () => {
    const { d, id, driver } = await offered();
    expect((await d.step(id, "decline", { reason: "VEHICLE_PROBLEM" })).status).toBe(200);
    expect((await row(id)).assignedDriverId).toBeNull();
    expect((await prisma.driver.findUniqueOrThrow({ where: { id: driver.driverId } })).isAvailableForAssignment).toBe(false);
  });
});

describe("SOS", () => {
  it("reaches the admins with the place, once, until one of them closes it", async () => {
    const { d, driver, shop } = await onTheRoad();
    expect((await d.call("post", "/sos", { kind: "ACCIDENT", latitude: 23.31, longitude: 72.11 })).status).toBe(201);
    expect((await d.call("post", "/sos", { kind: "ACCIDENT", latitude: 23.32, longitude: 72.12 })).status).toBe(201);
    await vi.waitFor(async () => expect(await prisma.notificationLog.count({ where: { organizationId: shop.organizationId, type: "DELIVERY_PROBLEM" } })).toBe(1));

    const { token: managerToken } = await addMember(shop, "MANAGER");
    expect((await request(app).get("/api/platform/sos-alerts").set("Authorization", `Bearer ${managerToken}`)).status).toBe(403);
    const admin = await getSuperAdminToken();
    const list = () => request(app).get("/api/platform/sos-alerts").set("Authorization", `Bearer ${admin}`);
    const mine = (await list()).body.data.open.filter((alert: { driver: { id: string } }) => alert.driver.id === driver.driverId);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ kind: "ACCIDENT", latitude: 23.32, orderNumbers: expect.any(String) });
    const closed = await request(app).post(`/api/platform/sos-alerts/${mine[0].id}/resolve`).set("Authorization", `Bearer ${admin}`).send({ note: "Called, only a scratch" });
    expect(closed.status).toBe(200);
    expect((await list()).body.data.closed[0]).toMatchObject({ id: mine[0].id, note: "Called, only a scratch" });
  });
});
