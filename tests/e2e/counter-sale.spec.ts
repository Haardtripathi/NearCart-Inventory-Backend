/** What the shop sells over its counter: finished in one step, and never rejected by the clock. */
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { sweepExpiredPendingOrders } from "../../src/jobs/order-confirmation-sweep";
import { createTestVariant } from "../helpers/catalog";
import { createShop, type Shop } from "../helpers/goods-payment";

let shop: Shop;
let item: Awaited<ReturnType<typeof createTestVariant>>;

const sell = (body: object) =>
  request(app)
    .post("/api/sales-orders")
    .set("Authorization", `Bearer ${shop.token}`)
    .set("x-organization-id", shop.organizationId)
    .send({ branchId: shop.branchId, source: "WALK_IN", status: "PENDING", paymentStatus: "PAID", ...body });
const onHand = async () => Number((await prisma.inventoryBalance.findFirstOrThrow({ where: { branchId: shop.branchId, variantId: item.variantId } })).onHand);
const orders = () => prisma.salesOrder.count({ where: { branchId: shop.branchId } });

beforeAll(async () => {
  shop = await createShop({ lat: 15.4989, lng: 73.8278 });
  item = await createTestVariant(shop.token, shop.organizationId);
  await prisma.product.update({ where: { id: item.productId }, data: { allowNegativeStock: false } });
  await prisma.inventoryBalance.upsert({
    where: { organizationId_branchId_variantId: { organizationId: shop.organizationId, branchId: shop.branchId, variantId: item.variantId } },
    update: { onHand: 5, reserved: 0 },
    create: { organizationId: shop.organizationId, branchId: shop.branchId, ...item, onHand: 5, reserved: 0 },
  });
});

describe("counter sale", () => {
  it("is delivered, paid and off the stock at once", async () => {
    const response = await sell({ handedOver: true, items: [{ ...item, quantity: 2 }] });
    expect(response.status).toBe(201);
    expect(response.body.data).toMatchObject({ status: "DELIVERED", paymentStatus: "PAID" });
    expect(await onHand()).toBe(3);
  });

  it("keeps a sale on credit unpaid", async () => {
    const response = await sell({ handedOver: true, paymentStatus: "UNPAID", items: [{ ...item, quantity: 1 }] });
    expect(response.body.data).toMatchObject({ status: "DELIVERED", paymentStatus: "UNPAID" });
    expect(await onHand()).toBe(2);
  });

  it("leaves nothing behind when there is too little stock", async () => {
    const before = await orders();
    const response = await sell({ handedOver: true, items: [{ ...item, quantity: 3 }] });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
    expect(await orders()).toBe(before);
    expect(await onHand()).toBe(2);
  });

  it("is not rejected by the clock when it waits as an order", async () => {
    const response = await sell({ source: "PHONE", items: [{ ...item, quantity: 1 }] });
    expect(response.body.data).toMatchObject({ status: "PENDING", confirmationDeadlineAt: null });
    await sweepExpiredPendingOrders();
    expect((await prisma.salesOrder.findUniqueOrThrow({ where: { id: response.body.data.id } })).status).toBe("PENDING");
    expect(await onHand()).toBe(2);
  });
});
