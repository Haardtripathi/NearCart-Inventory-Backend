/** A new order tells the shop which items it is short of, before it taps Confirm (withStockLeft). */
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { confirmSalesOrder, createSalesOrder, createTestVariant } from "../helpers/catalog";
import { createShop, type Shop } from "../helpers/goods-payment";

let shop: Shop;
let item: Awaited<ReturnType<typeof createTestVariant>>;

/** The helper's products may go below zero; a real shop's don't. */
async function createProduct() {
  const variant = await createTestVariant(shop.token, shop.organizationId);
  await prisma.product.update({ where: { id: variant.productId }, data: { allowNegativeStock: false } });
  return variant;
}

const setStock = (data: { onHand: number; reserved: number }) =>
  prisma.inventoryBalance.upsert({
    where: { organizationId_branchId_variantId: { organizationId: shop.organizationId, branchId: shop.branchId, variantId: item.variantId } },
    update: data,
    create: { organizationId: shop.organizationId, branchId: shop.branchId, ...item, ...data },
  });
const stockLeft = async (id: string) => {
  const response = await request(app).get(`/api/sales-orders/${id}`).set("Authorization", `Bearer ${shop.token}`).set("x-organization-id", shop.organizationId);
  expect(response.status).toBe(200);
  return response.body.data.items[0].stockLeft;
};

beforeAll(async () => {
  shop = await createShop({ lat: 15.4989, lng: 73.8278 });
  item = await createProduct();
});

describe("stock left on a new order", () => {
  it("is what the branch has free, and is gone once the order is confirmed", async () => {
    const id = await createSalesOrder(shop.token, shop.organizationId, shop.branchId, { ...item, quantity: 3 });
    await setStock({ onHand: 5, reserved: 4 });
    expect(await stockLeft(id)).toBe(1);

    await setStock({ onHand: 5, reserved: 0 });
    expect(await stockLeft(id)).toBe(5);
    await confirmSalesOrder(shop.token, shop.organizationId, id);
    expect(await stockLeft(id)).toBeUndefined();
  });

  it("is not a number for a product whose stock isn't counted", async () => {
    await prisma.product.update({ where: { id: item.productId }, data: { trackInventory: false } });
    const id = await createSalesOrder(shop.token, shop.organizationId, shop.branchId, { ...item, quantity: 3 });
    expect(await stockLeft(id)).toBeNull();
    await prisma.product.update({ where: { id: item.productId }, data: { trackInventory: true } });
  });

  it("is zero for a product the branch never had", async () => {
    const other = await createProduct();
    await prisma.inventoryBalance.deleteMany({ where: { variantId: other.variantId } });
    const id = await createSalesOrder(shop.token, shop.organizationId, shop.branchId, { ...other, quantity: 1 });
    expect(await stockLeft(id)).toBe(0);
  });
});
