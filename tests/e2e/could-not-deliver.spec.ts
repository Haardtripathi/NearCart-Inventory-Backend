/**
 * The driver is at the door and nobody can take the order (owner's decision 2026-12-19): the items
 * go back into stock, the shop and NearCart are told, and the driver still earns the fare.
 */
import { describe, expect, it, vi } from "vitest";
import request from "supertest";

vi.mock("../../src/services/order-event-webhook.service", () => ({ notifyOrderEvent: vi.fn(async () => undefined) }));

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { notifyOrderEvent } from "../../src/services/order-event-webhook.service";
import { getSuperAdminToken } from "../helpers/auth";
import { confirmSalesOrder, createOrgWithGeoBranch, createTestVariant, markSalesOrderReady } from "../helpers/catalog";
import { setupVerifiedDriver } from "../helpers/driver";
import { offsetCoords, type LatLng } from "../helpers/geo";
import { uniqueSuffix } from "../helpers/ids";

// Jaipur — dedicated to this file (see driver-auto-assignment.spec.ts for why every geo spec gets
// its own far-apart city). Each test below shifts 40 km further east so tests in this file can't
// see each other's drivers either (DRIVER_MATCH_RADIUS_KM).
const CITY = { lat: 26.9124, lng: 75.7873 };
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


async function driverPost(token: string, orderId: string, step: string, body: object = {}) {
  return request(app).post(`/api/driver/orders/${orderId}/${step}`).set("Authorization", `Bearer ${token}`).send(body);
}

async function driverGet(token: string, path: string) {
  const response = await request(app).get(`/api/driver/${path}`).set("Authorization", `Bearer ${token}`);
  expect(response.status).toBe(200);
  return response.body.data;
}

async function stockOf(shop: Shop) {
  const rows = await prisma.inventoryBalance.findMany({ where: { branchId: shop.branchId, variant: { productId: shop.productId } } });
  return rows.reduce((sum, row) => sum + Number(row.onHand), 0);
}

describe("couldn't deliver", () => {
  it("returns the items to the shop's stock, tells the shop and NearCart, and pays the driver", async () => {
    const origin = nextArea();
    const shop = await createShop(origin);
    const before = await stockOf(shop);
    const drop = offsetCoords(origin, { north: 2, east: 0 });
    const orderId = await pushOrder(shop, { drop, phone: phone() });
    expect(await stockOf(shop)).toBe(before - 1);
    const driver = await setupVerifiedDriver(shop.token, { latitude: origin.lat, longitude: origin.lng });
    await markSalesOrderReady(shop.token, shop.organizationId, orderId);

    // Not before pickup — that is a decline.
    expect((await driverPost(driver.token, orderId, "could-not-deliver", { reason: "CUSTOMER_UNREACHABLE" })).status).toBe(400);
    expect((await driverPost(driver.token, orderId, "pickup")).status).toBe(200);
    expect((await driverPost(driver.token, orderId, "could-not-deliver", { reason: "BORED" })).status).toBe(400);

    const other = await setupVerifiedDriver(shop.token, { latitude: origin.lat + 1, longitude: origin.lng });
    expect((await driverPost(other.token, orderId, "could-not-deliver", { reason: "OTHER" })).status).toBe(404);

    vi.mocked(notifyOrderEvent).mockClear();
    // Two taps at once: one return, stock back once.
    const answers = await Promise.all([1, 2].map(() => driverPost(driver.token, orderId, "could-not-deliver", { reason: "CUSTOMER_UNREACHABLE" })));
    expect(answers.map((answer) => answer.status)).toContain(200);
    const repeat = await driverPost(driver.token, orderId, "could-not-deliver", { reason: "CUSTOMER_UNREACHABLE" });
    expect(repeat.status).toBe(200);
    expect(repeat.body.data).toMatchObject({ status: "RETURNED", rejectionReason: "Customer not reachable" });
    expect(await stockOf(shop)).toBe(before);

    const row = await orderRow(orderId);
    expect(row).toMatchObject({ status: "RETURNED", paymentStatus: "UNPAID", rejectionReason: "Customer not reachable" });
    const fare = Number(row.driverDeliveryFee);
    expect(fare).toBeGreaterThan(0);

    const sent = vi.mocked(notifyOrderEvent).mock.calls.map(([event]) => event);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ status: "RETURNED", eventType: "DELIVERY_FAILED", rejectionReason: "Customer not reachable" });
    await vi.waitFor(async () => {
      const logs = await prisma.notificationLog.findMany({ where: { organizationId: shop.organizationId } });
      expect(logs.filter((log) => log.title.endsWith("is coming back"))).toHaveLength(1);
      const trip = await prisma.deliveryTrip.findUniqueOrThrow({ where: { id: row.deliveryTripId! } });
      expect(trip.status).toBe("COMPLETED");
    }, 5000);

    const earnings = await driverGet(driver.token, "earnings/summary?range=today");
    expect(earnings.totalEarnings).toBeCloseTo(fare, 2);
    expect(earnings.lifetime.totalEarnings).toBeCloseTo(fare, 2);
    // The shop's sales figures: an order, but not a sale.
    const overview = await request(app)
      .get("/api/analytics/overview")
      .set("Authorization", `Bearer ${shop.token}`)
      .set("x-organization-id", shop.organizationId);
    expect(overview.status).toBe(200);
    expect(overview.body.data.salesTrend.at(-1)).toMatchObject({ orders: 1, sales: 0, revenue: "0.00" });
    const history = await driverGet(driver.token, "orders/history");
    expect(history.orders.map((order: { id: string }) => order.id)).toEqual([orderId]);

    // For an hour the driver can still reach the customer. After that nobody can look up who lives where.
    const [fresh] = history.orders;
    expect(fresh.customer.phone).toBeTruthy();
    await prisma.salesOrder.update({ where: { id: orderId }, data: { deliveredAt: new Date(Date.now() - 61 * 60_000), notes: "Key under the mat" } });
    const [old] = (await driverGet(driver.token, "orders/history")).orders;
    expect(old).toMatchObject({ customer: { phone: null }, notes: null, deliveryAddress: "Address hidden after the delivery", deliveryProofPhotoUrls: [] });
    expect(JSON.stringify(old)).not.toContain(fresh.customer.phone);
    // The driver is free again, and the closed order can't be delivered or cancelled any more.
    expect(await driverGet(driver.token, "orders")).toEqual([]);
    expect((await driverPost(driver.token, orderId, "deliver")).status).toBe(400);
    const cancel = await request(app)
      .post(`/api/sales-orders/${orderId}/cancel`)
      .set("Authorization", `Bearer ${shop.token}`)
      .set("x-organization-id", shop.organizationId);
    expect(cancel.status).toBe(400);
    expect(await stockOf(shop)).toBe(before);
  });

  it("keeps the trip's full fare when one of its orders comes back", async () => {
    const origin = nextArea();
    const shop = await createShop(origin);
    const orders: string[] = [];
    for (const east of [0, 0.2]) {
      orders.push(await pushOrder(shop, { drop: offsetCoords(origin, { north: 2, east }), phone: phone(), speed: "SAVER" }));
    }
    for (const id of orders) await markSalesOrderReady(shop.token, shop.organizationId, id);
    const driver = await setupVerifiedDriver(shop.token, { latitude: origin.lat, longitude: origin.lng });
    await vi.waitFor(async () => expect(await driverGet(driver.token, "orders")).toHaveLength(2), 8000);
    const fare = (await driverGet(driver.token, "orders/trip")).driverFare as number;

    for (const id of orders) expect((await driverPost(driver.token, id, "pickup")).status).toBe(200);
    expect((await driverPost(driver.token, orders[0]!, "could-not-deliver", { reason: "CUSTOMER_REFUSED" })).status).toBe(200);
    await vi.waitFor(async () => {
      const trip = await driverGet(driver.token, "orders/trip");
      expect(trip.stops.flatMap((stop: { orderIds: string[] }) => stop.orderIds)).toEqual([orders[1]]);
    }, 5000);
    expect((await driverPost(driver.token, orders[1]!, "deliver")).status).toBe(200);
    const earnings = await driverGet(driver.token, "earnings/summary?range=today");
    expect(earnings.totalEarnings).toBeCloseTo(fare, 1);
  });
});
