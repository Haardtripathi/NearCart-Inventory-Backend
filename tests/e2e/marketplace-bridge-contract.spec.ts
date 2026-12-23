/**
 * Marketplace bridge contract — customer-side edges found in the 2026-12-09 customer-flow audit.
 *
 *  - A customer cancel may only cancel a PENDING order: once the shop has confirmed, the bridge
 *    answers 409 with the real status and moves no stock. Only NearCart's retry sweep
 *    (`reason: SYNC_RETRY`) may still cancel a confirmed order (with stock reversal).
 *  - Line prices are rounded to whole rupees exactly like the price the customer was shown.
 *  - availability-check reports a stale variantId as unavailable instead of silently swapping in
 *    the default variant.
 *  - A partial-fulfilment answer after the shop rejected/cancelled is a quiet no-op, and the open
 *    proposal is cleared.
 */
import { describe, expect, it } from "vitest";
import request from "supertest";

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { getSuperAdminToken } from "../helpers/auth";
import { confirmSalesOrder, createOrgWithGeoBranch, createTestVariant } from "../helpers/catalog";
import { uniqueSuffix } from "../helpers/ids";

// Bhopal — dedicated to this file so its orders can never be matched by another file's driver.
const BRANCH_ORIGIN = { lat: 23.2599, lng: 77.4126 };
const INTERNAL_TOKEN = process.env.MARKETPLACE_INTERNAL_TOKEN!;

type Scenario = {
  token: string;
  organizationId: string;
  branchId: string;
  productId: string;
  variantId: string;
  secondProductId: string;
  orderId: string;
  externalOrderId: string;
};

async function setupBridgedOrder(): Promise<Scenario> {
  const token = await getSuperAdminToken();
  const { organizationId, branchId } = await createOrgWithGeoBranch(token, {
    latitude: BRANCH_ORIGIN.lat,
    longitude: BRANCH_ORIGIN.lng,
  });
  const first = await createTestVariant(token, organizationId);
  const second = await createTestVariant(token, organizationId);
  const externalOrderId = `nc-contract-${uniqueSuffix()}`;

  const push = await request(app)
    .post(`/api/internal/marketplace/organizations/${organizationId}/sales-orders`)
    .set("x-internal-service-token", INTERNAL_TOKEN)
    .send({
      branchId,
      externalOrderId,
      customer: {
        name: "Contract Customer",
        phone: `9${Math.floor(100000000 + Math.random() * 899999999)}`,
        addressLine: "3 Contract Street",
        latitude: BRANCH_ORIGIN.lat + 0.005,
        longitude: BRANCH_ORIGIN.lng + 0.005,
      },
      items: [
        { inventoryProductId: first.productId, inventoryVariantId: first.variantId, quantity: 2, unitPrice: 25 },
        { inventoryProductId: second.productId, inventoryVariantId: null, quantity: 1, unitPrice: 25 },
      ],
      notes: null,
    });

  expect(push.status).toBe(201);

  return {
    token,
    organizationId,
    branchId,
    productId: first.productId,
    variantId: first.variantId,
    secondProductId: second.productId,
    orderId: push.body.data.salesOrderId as string,
    externalOrderId,
  };
}

function bridgeCancel(scenario: Scenario, body?: Record<string, unknown>) {
  const call = request(app)
    .patch(
      `/api/internal/marketplace/organizations/${scenario.organizationId}/sales-orders/by-external/${scenario.externalOrderId}/cancel`,
    )
    .set("x-internal-service-token", INTERNAL_TOKEN);

  return body ? call.send(body) : call;
}

function bridgeStatus(scenario: Scenario) {
  return request(app)
    .get(`/api/internal/marketplace/sales-orders/by-external/${scenario.externalOrderId}`)
    .set("x-internal-service-token", INTERNAL_TOKEN);
}

function staffAction(scenario: Scenario, action: "reject" | "cancel", body: Record<string, unknown> = {}) {
  return request(app)
    .post(`/api/sales-orders/${scenario.orderId}/${action}`)
    .set("Authorization", `Bearer ${scenario.token}`)
    .set("x-organization-id", scenario.organizationId)
    .send(body);
}

async function proposePartial(scenario: Scenario) {
  const items = await prisma.salesOrderItem.findMany({
    where: { salesOrderId: scenario.orderId },
    orderBy: { createdAt: "asc" },
  });

  await request(app)
    .post(`/api/sales-orders/${scenario.orderId}/propose-partial`)
    .set("Authorization", `Bearer ${scenario.token}`)
    .set("x-organization-id", scenario.organizationId)
    .send({ items: [{ salesOrderItemId: items[1]!.id, availableQuantity: 0 }] })
    .expect(200);
}

function respond(scenario: Scenario, accepted: boolean) {
  return request(app)
    .post(
      `/api/internal/marketplace/organizations/${scenario.organizationId}/sales-orders/by-external/${scenario.externalOrderId}/partial-response`,
    )
    .set("x-internal-service-token", INTERNAL_TOKEN)
    .send({ accepted });
}

function countMovements(orderId: string, movementType: "SALE" | "SALE_CANCEL") {
  return prisma.inventoryLedger.count({ where: { referenceId: orderId, movementType } });
}

describe("marketplace bridge: customer cancel", () => {
  it("cancels a pending order (no body = customer cancel) without touching stock", async () => {
    const scenario = await setupBridgedOrder();

    const response = await bridgeCancel(scenario);

    expect(response.status).toBe(200);
    expect(response.body.data.status).toBe("CANCELLED");
    expect(await countMovements(scenario.orderId, "SALE_CANCEL")).toBe(0);
  });

  it("refuses with 409 + the current status once the shop has confirmed, and reverses nothing", async () => {
    const scenario = await setupBridgedOrder();
    await confirmSalesOrder(scenario.token, scenario.organizationId, scenario.orderId);

    const response = await bridgeCancel(scenario, { reason: "CUSTOMER" });

    expect(response.status).toBe(409);
    expect(response.body.errors).toMatchObject({ status: "CONFIRMED", salesOrderId: scenario.orderId });

    const stored = await prisma.salesOrder.findUniqueOrThrow({ where: { id: scenario.orderId } });
    expect(stored.status).toBe("CONFIRMED");
    expect(await countMovements(scenario.orderId, "SALE_CANCEL")).toBe(0);
  });

  it("still lets NearCart's retry sweep (SYNC_RETRY) cancel a confirmed order, reversing its stock", async () => {
    const scenario = await setupBridgedOrder();
    await confirmSalesOrder(scenario.token, scenario.organizationId, scenario.orderId);

    const response = await bridgeCancel(scenario, { reason: "SYNC_RETRY" });

    expect(response.status).toBe(200);
    expect(response.body.data.status).toBe("CANCELLED");
    expect(await countMovements(scenario.orderId, "SALE_CANCEL")).toBe(2);
  });

  it("answers 409 with the status for an already-closed order on either path", async () => {
    const scenario = await setupBridgedOrder();
    await staffAction(scenario, "reject", { rejectionReason: "Closed today" }).expect(200);

    const customer = await bridgeCancel(scenario);
    expect(customer.status).toBe(409);
    expect(customer.body.errors.status).toBe("REJECTED");

    const retry = await bridgeCancel(scenario, { reason: "SYNC_RETRY" });
    expect(retry.status).toBe(409);
    expect(retry.body.errors.status).toBe("REJECTED");
  });

  it("rejects an unknown cancel reason", async () => {
    const scenario = await setupBridgedOrder();
    expect((await bridgeCancel(scenario, { reason: "WHATEVER" })).status).toBe(400);
  });
});

describe("marketplace bridge: line prices match what the customer was charged", () => {
  it("stores the rounded selling price, the same figure the catalog and availability-check show", async () => {
    const token = await getSuperAdminToken();
    const { organizationId, branchId } = await createOrgWithGeoBranch(token, {
      latitude: BRANCH_ORIGIN.lat,
      longitude: BRANCH_ORIGIN.lng,
    });
    const product = await createTestVariant(token, organizationId);
    await prisma.productVariant.update({ where: { id: product.variantId }, data: { sellingPrice: 12.5 } });

    const availability = await request(app)
      .post(`/api/internal/marketplace/organizations/${organizationId}/availability-check`)
      .set("x-internal-service-token", INTERNAL_TOKEN)
      .send({ branchId, items: [{ productId: product.productId, variantId: product.variantId, quantity: 2 }] });
    expect(availability.status).toBe(200);
    const shownPrice = availability.body.data.items[0].price as number;
    expect(shownPrice).toBe(13);

    const push = await request(app)
      .post(`/api/internal/marketplace/organizations/${organizationId}/sales-orders`)
      .set("x-internal-service-token", INTERNAL_TOKEN)
      .send({
        branchId,
        externalOrderId: `nc-round-${uniqueSuffix()}`,
        customer: { name: "Rounding Customer", phone: `9${Math.floor(100000000 + Math.random() * 899999999)}` },
        items: [{ inventoryProductId: product.productId, inventoryVariantId: product.variantId, quantity: 2, unitPrice: shownPrice }],
      });
    expect(push.status).toBe(201);

    const stored = await prisma.salesOrder.findUniqueOrThrow({
      where: { id: push.body.data.salesOrderId },
      include: { items: true },
    });
    expect(Number(stored.items[0]!.unitPrice)).toBe(13);
    expect(Number(stored.items[0]!.lineTotal)).toBe(26);
    expect(Number(stored.subtotal)).toBe(26);
    expect(Number(stored.total)).toBe(26);
  });
});

describe("marketplace bridge: availability-check with a stale variant", () => {
  it("reports the line as unavailable instead of quietly pricing the default variant", async () => {
    const scenario = await setupBridgedOrder();

    const response = await request(app)
      .post(`/api/internal/marketplace/organizations/${scenario.organizationId}/availability-check`)
      .set("x-internal-service-token", INTERNAL_TOKEN)
      .send({
        branchId: scenario.branchId,
        items: [
          { productId: scenario.productId, variantId: "variant-that-was-deleted", quantity: 1 },
          { productId: scenario.productId, variantId: null, quantity: 1 },
        ],
      });

    expect(response.status).toBe(200);
    const [stale, defaulted] = response.body.data.items;
    expect(stale).toMatchObject({
      productId: scenario.productId,
      variantId: "variant-that-was-deleted",
      status: "NOT_FOUND",
      code: "VARIANT_UNAVAILABLE",
      quantityAccepted: 0,
      price: null,
    });
    // The product still exists, so the line carries it (NearCart names the dropped item).
    expect(stale.product.id).toBe(scenario.productId);
    // No variant named = the default variant, as before.
    expect(defaulted.variantId).toBe(scenario.variantId);
    expect(defaulted.status).not.toBe("NOT_FOUND");
    expect(response.body.data.summary.invalidCount).toBeGreaterThanOrEqual(1);
  });
});

describe("marketplace bridge: partial-fulfilment answer after the shop closed the order", () => {
  for (const action of ["reject", "cancel"] as const) {
    it(`a reply after the shop's ${action} is a quiet no-op reporting the real status, and the proposal is cleared`, async () => {
      const scenario = await setupBridgedOrder();
      await proposePartial(scenario);

      await staffAction(scenario, action, action === "reject" ? { rejectionReason: "Out of stock" } : {}).expect(200);

      const expectedStatus = action === "reject" ? "REJECTED" : "CANCELLED";

      const status = await bridgeStatus(scenario);
      expect(status.body.data.status).toBe(expectedStatus);
      expect(status.body.data.partialFulfilment).toBeNull();

      const stored = await prisma.salesOrder.findUniqueOrThrow({ where: { id: scenario.orderId } });
      expect(JSON.stringify(stored.deliveryAddress ?? {})).not.toContain("partialFulfilment");

      for (const accepted of [true, false]) {
        const reply = await respond(scenario, accepted);
        expect(reply.status).toBe(200);
        expect(reply.body.data).toMatchObject({ applied: false, status: expectedStatus, partialFulfilment: null });
      }

      expect((await prisma.salesOrder.findUniqueOrThrow({ where: { id: scenario.orderId } })).status).toBe(expectedStatus);
    });
  }

  it("a reply to an order whose (legacy) open proposal was never cleared is also a no-op", async () => {
    const scenario = await setupBridgedOrder();
    await proposePartial(scenario);
    const before = await prisma.salesOrder.findUniqueOrThrow({ where: { id: scenario.orderId } });
    // Simulate a row rejected before reject cleared proposals: status moved, proposal left open.
    await prisma.salesOrder.update({
      where: { id: scenario.orderId },
      data: { status: "REJECTED", deliveryAddress: before.deliveryAddress ?? undefined },
    });

    expect((await bridgeStatus(scenario)).body.data.partialFulfilment).toBeNull();

    const reply = await respond(scenario, true);
    expect(reply.status).toBe(200);
    expect(reply.body.data).toMatchObject({ applied: false, status: "REJECTED" });
  });

  it("a customer cancel while a proposal is open clears it", async () => {
    const scenario = await setupBridgedOrder();
    await proposePartial(scenario);

    expect((await bridgeCancel(scenario)).status).toBe(200);
    expect((await bridgeStatus(scenario)).body.data.partialFulfilment).toBeNull();
  });
});

describe("marketplace bridge: delivery photos on by-external reads", () => {
  it("returns all persisted photos and keeps the first-photo compatibility field", async () => {
    const scenario = await setupBridgedOrder();
    const photos = [
      "https://res.cloudinary.com/nearcart-test/image/upload/delivery-one.jpg",
      "https://res.cloudinary.com/nearcart-test/image/upload/delivery-two.jpg",
    ];

    await prisma.salesOrder.update({
      where: { id: scenario.orderId },
      data: {
        status: "DELIVERED",
        deliveryProofPhotoUrl: photos[0],
        deliveryProofPhotoUrls: photos,
      },
    });

    const response = await bridgeStatus(scenario);
    expect(response.status).toBe(200);
    expect(response.body.data.deliveryProofPhotoUrl).toBe(photos[0]);
    expect(response.body.data.deliveryProofPhotoUrls).toEqual(photos);
  });
});
