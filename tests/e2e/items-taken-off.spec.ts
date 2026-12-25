/** "Something is missing" after the shop accepted: the order gets smaller, the customer is told and may cancel. */
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/config/prisma";
import { createTestVariant } from "../helpers/catalog";
import { areaMaker, asDriver, asShop, createShop, FEE, INTERNAL_TOKEN, newDriver, PRICE, pushOrder, row, type Shop } from "../helpers/goods-payment";

const area = areaMaker({ lat: 26.9124, lng: 75.7873 }); // Jaipur, this file only
const RICE = 25; // createTestVariant's price

const bridge = (shop: Shop, method: "get" | "patch", externalOrderId: string, path = "", body?: object) =>
  request(app)[method](`/api/internal/marketplace/organizations/${shop.organizationId}/sales-orders/by-external/${externalOrderId}${path}`)
    .set("x-internal-service-token", INTERNAL_TOKEN).send(body);
const status = (externalOrderId: string) =>
  request(app).get(`/api/internal/marketplace/sales-orders/by-external/${externalOrderId}`).set("x-internal-service-token", INTERNAL_TOKEN);

async function stock(shop: Shop, variantId: string) {
  return Number((await prisma.inventoryBalance.findFirstOrThrow({ where: { branchId: shop.branchId, variantId } })).onHand);
}

/** 10 × the shop's own item (₹50) and 4 × rice (₹25): goods ₹600, bill ₹630. */
async function acceptedOrder(wishes?: object) {
  const shop = await createShop(area());
  const rice = await createTestVariant(shop.token, shop.organizationId);
  const riceVariantId = (await prisma.productVariant.findFirstOrThrow({ where: { productId: rice.productId } })).id;
  await asShop(shop).call("post", "/inventory/adjustments", { branchId: shop.branchId, variantId: riceVariantId, quantity: 20, direction: "IN", note: "test" });
  const { id, externalOrderId } = await pushOrder(shop, {
    payable: 10 * PRICE + 4 * RICE + FEE,
    extra: {
      items: [
        { inventoryProductId: shop.productId, inventoryVariantId: null, quantity: 10, unitPrice: PRICE },
        { inventoryProductId: rice.productId, inventoryVariantId: null, quantity: 4, unitPrice: RICE },
      ],
      payment: { method: "COD", status: "PENDING", itemTotal: 600, deliveryFee: FEE, discountTotal: 0, amountPayable: 630, currency: "INR" },
      ...(wishes ? { wishes } : {}),
    },
  });
  const { call, order } = asShop(shop);
  expect((await call("post", `/sales-orders/${id}/confirm`)).status).toBe(200);
  const items = (await order(id)).items as Array<{ id: string; variantId: string }>;
  const itemOf = (variantId: string) => items.find((item) => item.variantId === variantId)!.id;
  return {
    shop, id, externalOrderId, riceVariantId, call, order,
    main: itemOf(shop.variantId), rice: itemOf(riceVariantId),
    takeOff: (list: Array<[string, number]>, more = {}) =>
      call("post", `/sales-orders/${id}/take-off`, { items: list.map(([salesOrderItemId, availableQuantity]) => ({ salesOrderItemId, availableQuantity })), ...more }),
  };
}

beforeAll(() => { env.DRIVER_GOODS_PAYMENT_ENABLED = true; });
afterAll(() => { env.DRIVER_GOODS_PAYMENT_ENABLED = false; });

describe("something is missing after accepting", () => {
  it("makes the order, the bill and the stock smaller, and a cancel later returns only what was left", async () => {
    const it = await acceptedOrder();
    const [mainBefore, riceBefore] = [await stock(it.shop, it.shop.variantId), await stock(it.shop, it.riceVariantId)];

    const first = await it.takeOff([[it.rice, 0], [it.main, 8]]);
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({ amountToCollect: 430, takenOff: { originalTotal: 600, total: 400, amountPayable: 430, customerMayCancel: true } });
    expect(Number(first.body.data.total)).toBe(400);
    expect(first.body.data.items).toHaveLength(1);
    // Nothing came back to the shelf: it isn't there.
    expect([await stock(it.shop, it.shop.variantId), await stock(it.shop, it.riceVariantId)]).toEqual([mainBefore, riceBefore]);

    // Again, while packing on: both rounds add up, counted from what the shop accepted.
    const second = await it.takeOff([[it.main, 7]]);
    expect(second.body.data.takenOff.items.map(({ fromQuantity, toQuantity }: { fromQuantity: number; toQuantity: number }) => [fromQuantity, toQuantity])).toEqual([[4, 0], [10, 7]]);
    expect(second.body.data.takenOff).toMatchObject({ originalTotal: 600, total: 350, amountPayable: 380 });

    expect((await it.call("post", `/sales-orders/${it.id}/cancel`)).status).toBe(200);
    expect(await stock(it.shop, it.shop.variantId)).toBe(mainBefore + 7);
    expect(await stock(it.shop, it.riceVariantId)).toBe(riceBefore);
  });

  it("sold out sets the stock to zero", async () => {
    const it = await acceptedOrder();
    await it.takeOff([[it.rice, 1]], { soldOut: true });
    expect(await stock(it.shop, it.riceVariantId)).toBe(0);
    // Untouched: this helper shop sells its main item below zero.
    expect(await stock(it.shop, it.shop.variantId)).toBe(-10);
  });

  it("refuses more than ordered, nothing changed, nothing left, and items of another order", async () => {
    const it = await acceptedOrder();
    for (const [list, message] of [
      [[[it.rice, 5]], /ordered only 4/], [[[it.rice, 4]], /what is missing/], [[[it.rice, 0], [it.main, 0]], /Cancel it instead/],
      [[["nope", 0]], /items of this order/], [[[it.rice, 1], [it.rice, 2]], /each of them once/],
    ] as Array<[Array<[string, number]>, RegExp]>) {
      const refused = await it.takeOff(list);
      expect(refused.status).toBe(400);
      expect(refused.body.message).toMatch(message);
    }
    expect(Number((await row(it.id)).total)).toBe(600);
  });

  it("not before accepting (the customer is asked then), and not after pickup", async () => {
    const shop = await createShop(area());
    const { id } = await pushOrder(shop);
    const { call, order } = asShop(shop);
    const item = (await order(id)).items[0].id;
    const takeOff = () => call("post", `/sales-orders/${id}/take-off`, { items: [{ salesOrderItemId: item, availableQuantity: 1 }] });
    expect((await takeOff()).status).toBe(400);
    await call("post", `/sales-orders/${id}/confirm`);
    await prisma.salesOrder.update({ where: { id }, data: { status: "OUT_FOR_DELIVERY", pickedUpAt: new Date() } });
    const late = await takeOff();
    expect([late.status, late.body.message]).toEqual([409, expect.stringMatching(/already took/)]);
  });

  it("the customer sees it and may cancel until pickup", async () => {
    const it = await acceptedOrder();
    // Accepted and complete: too late to cancel.
    expect((await bridge(it.shop, "patch", it.externalOrderId, "/cancel", { reason: "CUSTOMER" })).status).toBe(409);
    await it.takeOff([[it.rice, 0]]);
    const seen = (await status(it.externalOrderId)).body.data;
    expect(seen.takenOff).toMatchObject({ total: 500, amountPayable: 530, customerMayCancel: true });
    expect(seen.takenOff.items).toMatchObject([{ fromQuantity: 4, toQuantity: 0, variantId: it.riceVariantId }]);
    const before = await stock(it.shop, it.shop.variantId);
    expect((await bridge(it.shop, "patch", it.externalOrderId, "/cancel", { reason: "CUSTOMER" })).status).toBe(200);
    expect((await row(it.id)).status).toBe("CANCELLED");
    expect(await stock(it.shop, it.shop.variantId)).toBe(before + 10);
    expect((await status(it.externalOrderId)).body.data.takenOff.customerMayCancel).toBe(false);
  });

  it("who said 'send the rest' can't cancel, unless less than half is left", async () => {
    const it = await acceptedOrder({ ifMissing: "SEND_REST" });
    expect((await it.takeOff([[it.rice, 0]])).body.data.takenOff.customerMayCancel).toBe(false);
    expect((await bridge(it.shop, "patch", it.externalOrderId, "/cancel", { reason: "CUSTOMER" })).status).toBe(409);
    expect((await it.takeOff([[it.main, 5]])).body.data.takenOff.customerMayCancel).toBe(true);
  });

  it("the driver pays the shop for what is there; once paid it is too late", async () => {
    const it = await acceptedOrder();
    const driver = asDriver(await newDriver(it.shop));
    expect((await it.call("patch", `/sales-orders/${it.id}/mark-ready`, {})).status).toBe(200);
    await expect.poll(async () => (await row(it.id)).assignedDriverId, { timeout: 5_000 }).not.toBeNull();
    await driver.accept(it.id);

    expect((await it.takeOff([[it.rice, 0]])).status).toBe(200);
    const seen = (await driver.orders()).find((order: { id: string }) => order.id === it.id);
    expect([seen.goodsPayment.amount, seen.amountToCollect, seen.items.length]).toEqual([500, 530, 1]);
    expect((await driver.pay([it.id], 600)).body.message).toMatch(/₹500/);
    expect((await driver.pay([it.id], 500)).status).toBe(200);

    const late = await it.takeOff([[it.main, 9]]);
    expect([late.status, late.body.message]).toEqual([409, expect.stringMatching(/already paid you ₹500/)]);
  });
});
