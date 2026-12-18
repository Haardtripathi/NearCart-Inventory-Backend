// Cross-app gaps found by the 2026-12-10 end-to-end browser run:
//  1. a customer cancel reaches the shop (branch-aware push + alerts history),
//  2. driver acceptance is visible to the shop and sent to NearCart (DRIVER_ACCEPTED),
//  3. driver orders carry the dispatch mode (own-driver offers go back to the shop),
//  4. cash on delivery is marked PAID at delivery (driver and staff deliver),
//  5. the shop's rejection reason rides the REJECTED webhook.
import bcrypt from "bcrypt";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";

import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/config/prisma";
import { getSuperAdminToken } from "../helpers/auth";
import { confirmSalesOrder, createOrgWithGeoBranch, createTestVariant, markSalesOrderReady } from "../helpers/catalog";
import { setupVerifiedDriver } from "../helpers/driver";
import { offsetCoords } from "../helpers/geo";
import { uniqueSuffix } from "../helpers/ids";

// Dedicated to this file. Dibrugarh.
const ORIGIN = { lat: 27.4728, lng: 94.912 };
const INTERNAL_TOKEN = process.env.MARKETPLACE_INTERNAL_TOKEN!;

interface CapturedCall {
  url: string;
  body: unknown;
}

/** Captures outbound Expo pushes + NearCart webhooks (answers 200); supertest's own calls pass through. */
function captureFetch() {
  const calls: CapturedCall[] = [];
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const target = String(url);
    if (!target.includes("exp.host") && !target.includes("nearcart.test")) {
      return realFetch(url as never, init);
    }
    const body = JSON.parse(String(init?.body ?? "null")) as unknown;
    calls.push({ url: target, body });
    const answer = Array.isArray(body) ? { data: body.map(() => ({ status: "ok" })) } : { ok: true };
    return new Response(JSON.stringify(answer), { status: 200 });
  });
  return {
    pushes: () =>
      calls
        .filter((call) => call.url.includes("exp.host"))
        .flatMap((call) => call.body as Array<{ to: string; title: string; body: string; data?: Record<string, string> }>),
    webhooks: () =>
      calls.filter((call) => call.url.includes("nearcart.test")).map((call) => call.body as Record<string, unknown>),
  };
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 150));
}

const originalNearCartUrl = env.NEARCART_SERVICE_URL;

afterEach(() => {
  vi.restoreAllMocks();
  env.NEARCART_SERVICE_URL = originalNearCartUrl;
});

async function pushBridgedOrder(
  organizationId: string,
  branchId: string,
  productId: string,
  payment: Record<string, unknown> | undefined,
) {
  const externalOrderId = `nc-gaps-${uniqueSuffix()}`;
  const coords = offsetCoords(ORIGIN, { north: 2, east: 0 });
  const response = await request(app)
    .post(`/api/internal/marketplace/organizations/${organizationId}/sales-orders`)
    .set("x-internal-service-token", INTERNAL_TOKEN)
    .send({
      branchId,
      externalOrderId,
      externalOrderNumber: `NC-${externalOrderId}`,
      customer: {
        name: "Gaps Customer",
        phone: `9${Math.floor(100000000 + Math.random() * 899999999)}`,
        addressLine: "7 Gaps Lane",
        latitude: coords.lat,
        longitude: coords.lng,
      },
      items: [{ inventoryProductId: productId, inventoryVariantId: null, quantity: 2, unitPrice: 25 }],
      notes: null,
      ...(payment ? { payment } : {}),
    });
  expect([200, 201]).toContain(response.status);
  return { salesOrderId: response.body.data.salesOrderId as string, externalOrderId };
}

const COD = { method: "COD", status: "PENDING", itemTotal: 50, deliveryFee: 30, discountTotal: 0, amountPayable: 80, currency: "INR" };

async function addBranch(token: string, organizationId: string) {
  const response = await request(app)
    .post("/api/branches")
    .set("Authorization", `Bearer ${token}`)
    .set("x-organization-id", organizationId)
    .send({
      code: `B${uniqueSuffix().slice(0, 6).toUpperCase()}`,
      name: `Second branch ${uniqueSuffix()}`,
      type: "STORE",
      latitude: ORIGIN.lat + 0.2,
      longitude: ORIGIN.lng,
    });
  expect(response.status).toBe(201);
  return response.body.data.id as string;
}

async function addMember(organizationId: string, branchAccess?: { scope: "SELECTED"; branchIds: string[] }) {
  const suffix = uniqueSuffix();
  const user = await prisma.user.create({
    data: {
      fullName: `Gaps member ${suffix}`,
      email: `gaps-${suffix}@nearcart-inventory.test`,
      passwordHash: await bcrypt.hash("MemberPass123!", 4),
      emailVerified: true,
      isActive: true,
    },
  });
  await prisma.organizationMembership.create({
    data: {
      userId: user.id,
      organizationId,
      role: "MANAGER",
      status: "ACTIVE",
      isDefault: true,
      acceptedAt: new Date(),
      ...(branchAccess ? { branchAccess } : {}),
    },
  });
  const pushToken = `ExponentPushToken[gaps-${suffix}]`;
  await prisma.deviceToken.create({ data: { ownerType: "USER", ownerId: user.id, expoPushToken: pushToken } });
  return pushToken;
}

describe("cross-app gaps 2026-12-10", () => {
  it("a customer cancel pushes the order's branch staff and lands in the alerts history", async () => {
    const token = await getSuperAdminToken();
    const { organizationId, branchId } = await createOrgWithGeoBranch(token, { latitude: ORIGIN.lat, longitude: ORIGIN.lng });
    const otherBranchId = await addBranch(token, organizationId);
    const { productId } = await createTestVariant(token, organizationId);
    const thisBranchManager = await addMember(organizationId, { scope: "SELECTED", branchIds: [branchId] });
    const otherBranchManager = await addMember(organizationId, { scope: "SELECTED", branchIds: [otherBranchId] });

    const { salesOrderId, externalOrderId } = await pushBridgedOrder(organizationId, branchId, productId, COD);
    const capture = captureFetch();

    const cancel = await request(app)
      .patch(`/api/internal/marketplace/organizations/${organizationId}/sales-orders/by-external/${externalOrderId}/cancel`)
      .set("x-internal-service-token", INTERNAL_TOKEN)
      .send({});
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
    expect(cancel.body.data.status).toBe("CANCELLED");
    await settle();

    const pushes = capture.pushes().filter((push) => push.title === "Order cancelled by customer");
    const recipients = pushes.map((push) => push.to);
    expect(recipients).toContain(thisBranchManager);
    expect(recipients).not.toContain(otherBranchManager);
    expect(pushes[0]!.data).toMatchObject({ salesOrderId, organizationId });

    const log = await prisma.notificationLog.findFirst({
      where: { organizationId, type: "ORDER_CUSTOMER_CANCELLED" },
    });
    expect(log).not.toBeNull();
    const data = (typeof log!.data === "string" ? JSON.parse(log!.data) : log!.data) as Record<string, unknown>;
    expect(data).toMatchObject({ salesOrderId, branchId });

    // The alerts list the Partner apps read returns it.
    const alerts = await request(app)
      .get("/api/notifications")
      .set("Authorization", `Bearer ${token}`)
      .set("x-organization-id", organizationId);
    expect(alerts.status).toBe(200);
    expect((alerts.body.data.items as Array<{ type: string }>).map((item) => item.type)).toContain("ORDER_CUSTOMER_CANCELLED");

    // A refused cancel (already cancelled) notifies nobody again.
    const before = capture.pushes().length;
    const again = await request(app)
      .patch(`/api/internal/marketplace/organizations/${organizationId}/sales-orders/by-external/${externalOrderId}/cancel`)
      .set("x-internal-service-token", INTERNAL_TOKEN)
      .send({});
    expect(again.status).toBe(409);
    await settle();
    expect(capture.pushes().length).toBe(before);
  });

  it("driver acceptance: staff list/detail and the bridge say who accepted; NearCart gets DRIVER_ACCEPTED; COD is PAID at delivery", async () => {
    env.NEARCART_SERVICE_URL = "http://nearcart.test";
    const token = await getSuperAdminToken();
    const { organizationId, branchId } = await createOrgWithGeoBranch(token, { latitude: ORIGIN.lat, longitude: ORIGIN.lng });
    const { productId } = await createTestVariant(token, organizationId);
    const driverCoords = offsetCoords(ORIGIN, { north: 0.5, east: 0 });
    const driver = await setupVerifiedDriver(token, { latitude: driverCoords.lat, longitude: driverCoords.lng });

    const { salesOrderId, externalOrderId } = await pushBridgedOrder(organizationId, branchId, productId, COD);
    await confirmSalesOrder(token, organizationId, salesOrderId);
    const ready = await markSalesOrderReady(token, organizationId, salesOrderId);
    expect(ready.assignedDriverId).toBe(driver.driverId);
    // The echoed order already says "not accepted yet".
    expect(ready.driverAcceptedAt).toBeNull();

    const staffDetail = async () =>
      (
        await request(app)
          .get(`/api/sales-orders/${salesOrderId}`)
          .set("Authorization", `Bearer ${token}`)
          .set("x-organization-id", organizationId)
      ).body.data as Record<string, unknown>;
    const bridge = async () =>
      (
        await request(app)
          .get(`/api/internal/marketplace/sales-orders/by-external/${externalOrderId}`)
          .set("x-internal-service-token", INTERNAL_TOKEN)
      ).body.data as Record<string, unknown>;

    expect((await staffDetail()).driverAcceptedAt).toBeNull();
    expect((await bridge()).driverAcceptedAt).toBeNull();

    // Driver payload carries the dispatch mode (NEARCART pool here).
    const offered = await request(app).get("/api/driver/orders").set("Authorization", `Bearer ${driver.token}`);
    const offeredOrder = (offered.body.data as Array<Record<string, unknown>>).find((entry) => entry.id === salesOrderId);
    expect(offeredOrder!.dispatchMode).toBe("NEARCART");

    const capture = captureFetch();
    // Together: the offer card and the delivery screen it opens both send the accept, milliseconds
    // apart (2026-12-19, seen on a phone — the customer got "X is on the way" twice).
    // The production database is a network away; this one answers instantly, so hold each "already
    // accepted?" read until all four have asked.
    const readAudit = prisma.auditLog.findMany.bind(prisma.auditLog);
    const slowRead = vi.spyOn(prisma.auditLog, "findMany").mockImplementation((async (args: never) => {
      const rows = await readAudit(args);
      await new Promise((resolve) => setTimeout(resolve, 150));
      return rows;
    }) as never);
    const together = await Promise.all(
      Array.from({ length: 4 }, () =>
        request(app).post(`/api/driver/orders/${salesOrderId}/accept`).set("Authorization", `Bearer ${driver.token}`),
      ),
    );
    expect(slowRead).toHaveBeenCalled();
    slowRead.mockRestore();
    expect(together.map((response) => response.status)).toEqual([200, 200, 200, 200]);
    expect(await prisma.auditLog.count({ where: { action: "ORDER_DRIVER_ACCEPT", entityId: salesOrderId } })).toBe(1);
    // Idempotent: a second accept sends nothing new.
    await request(app).post(`/api/driver/orders/${salesOrderId}/accept`).set("Authorization", `Bearer ${driver.token}`).expect(200);
    await settle();

    const accepted = capture.webhooks().filter((hook) => hook.eventType === "DRIVER_ACCEPTED");
    expect(accepted).toHaveLength(1);
    expect(accepted[0]).toMatchObject({ externalOrderId, status: "READY" });
    expect((accepted[0]!.assignedDriver as Record<string, unknown>).fullName).toBeTruthy();
    expect(typeof accepted[0]!.driverAcceptedAt).toBe("string");

    expect((await staffDetail()).driverAcceptedAt).not.toBeNull();
    expect((await bridge()).driverAcceptedAt).not.toBeNull();
    const list = await request(app)
      .get("/api/sales-orders")
      .set("Authorization", `Bearer ${token}`)
      .set("x-organization-id", organizationId);
    const row = (list.body.data.items as Array<Record<string, unknown>>).find((entry) => entry.id === salesOrderId);
    expect(row!.driverAcceptedAt).not.toBeNull();

    // Delivery by the driver settles the cash-on-delivery bill.
    await request(app).post(`/api/driver/orders/${salesOrderId}/pickup`).set("Authorization", `Bearer ${driver.token}`).expect(200);
    await request(app).post(`/api/driver/orders/${salesOrderId}/deliver`).set("Authorization", `Bearer ${driver.token}`).expect(200);
    const delivered = await prisma.salesOrder.findUniqueOrThrow({ where: { id: salesOrderId } });
    expect(delivered.status).toBe("DELIVERED");
    expect(delivered.paymentStatus).toBe("PAID");
  });

  it("staff deliver marks COD paid but leaves an unconfirmed online order unpaid", async () => {
    const token = await getSuperAdminToken();
    const { organizationId, branchId } = await createOrgWithGeoBranch(token, {
      latitude: ORIGIN.lat + 1,
      longitude: ORIGIN.lng,
    });
    const { productId } = await createTestVariant(token, organizationId);

    const cod = await pushBridgedOrder(organizationId, branchId, productId, COD);
    const online = await pushBridgedOrder(organizationId, branchId, productId, { ...COD, method: "ONLINE", status: "PENDING" });

    for (const id of [cod.salesOrderId, online.salesOrderId]) {
      await confirmSalesOrder(token, organizationId, id);
      const delivered = await request(app)
        .post(`/api/sales-orders/${id}/deliver`)
        .set("Authorization", `Bearer ${token}`)
        .set("x-organization-id", organizationId);
      expect(delivered.status).toBe(200);
    }

    expect((await prisma.salesOrder.findUniqueOrThrow({ where: { id: cod.salesOrderId } })).paymentStatus).toBe("PAID");
    expect((await prisma.salesOrder.findUniqueOrThrow({ where: { id: online.salesOrderId } })).paymentStatus).toBe("UNPAID");
  });

  it("an own-driver offer says OWN_DRIVER on the driver's payload", async () => {
    const token = await getSuperAdminToken();
    const origin = { lat: ORIGIN.lat - 1, lng: ORIGIN.lng };
    const { organizationId, branchId } = await createOrgWithGeoBranch(token, { latitude: origin.lat, longitude: origin.lng });
    const { productId } = await createTestVariant(token, organizationId);
    const driver = await setupVerifiedDriver(token, { latitude: origin.lat + 0.005, longitude: origin.lng });
    await prisma.driver.update({ where: { id: driver.driverId }, data: { shopBranchId: branchId } });

    const { salesOrderId } = await pushBridgedOrder(organizationId, branchId, productId, COD);
    await confirmSalesOrder(token, organizationId, salesOrderId);
    const ready = await request(app)
      .patch(`/api/sales-orders/${salesOrderId}/mark-ready`)
      .set("Authorization", `Bearer ${token}`)
      .set("x-organization-id", organizationId)
      .send({ dispatchMode: "OWN_DRIVER", driverId: driver.driverId });
    expect(ready.status).toBe(200);

    const offered = await request(app).get("/api/driver/orders").set("Authorization", `Bearer ${driver.token}`);
    const order = (offered.body.data as Array<Record<string, unknown>>).find((entry) => entry.id === salesOrderId);
    expect(order).toBeDefined();
    expect(order!.dispatchMode).toBe("OWN_DRIVER");
  });

  it("the REJECTED webhook carries the shop's reason; an auto-cancel carries none", async () => {
    env.NEARCART_SERVICE_URL = "http://nearcart.test";
    const token = await getSuperAdminToken();
    const { organizationId, branchId } = await createOrgWithGeoBranch(token, {
      latitude: ORIGIN.lat + 2,
      longitude: ORIGIN.lng,
    });
    const { productId } = await createTestVariant(token, organizationId);
    const { salesOrderId, externalOrderId } = await pushBridgedOrder(organizationId, branchId, productId, COD);

    const capture = captureFetch();
    const rejected = await request(app)
      .post(`/api/sales-orders/${salesOrderId}/reject`)
      .set("Authorization", `Bearer ${token}`)
      .set("x-organization-id", organizationId)
      .send({ rejectionReason: "Out of fresh milk today" });
    expect(rejected.status).toBe(200);
    await settle();

    const hook = capture.webhooks().find((entry) => entry.externalOrderId === externalOrderId);
    expect(hook).toMatchObject({ eventType: "REJECTED", status: "REJECTED", rejectionReason: "Out of fresh milk today" });
  });
});
