/** "Expires soon": a date on a delivery is enough, and the list says about how much of it is still there. */
import request from "supertest";
import { describe, expect, it } from "vitest";

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { areaMaker, createShop, type Shop } from "../helpers/goods-payment";
import { uniqueSuffix } from "../helpers/ids";

const nextArea = areaMaker({ lat: 13.3409, lng: 74.7421 });
const day = (offset: number) => new Date(Date.now() + 5.5 * 3_600_000 + offset * 86_400_000).toISOString().slice(0, 10);
const api = (shop: Shop, method: "get" | "post", path: string, body?: object) => {
  const call = request(app)[method](`/api${path}`).set("authorization", `Bearer ${shop.token}`).set("x-organization-id", shop.organizationId);
  return body ? call.send(body) : call;
};

async function shopWithBiscuits() {
  const shop = await createShop(nextArea());
  const product = await api(shop, "post", "/products", {
    name: `Biscuits ${uniqueSuffix()}`, productType: "SIMPLE", trackInventory: true, hasVariants: false,
    variants: [{ name: "200 g", sku: `BIS-${uniqueSuffix()}`, sellingPrice: 30, costPrice: 20 }],
  });
  expect(product.status, JSON.stringify(product.body)).toBe(201);
  const variantId = product.body.data.variants[0].id as string;
  const move = (direction: "IN" | "OUT", quantity: number, expiryDate?: string) =>
    api(shop, "post", "/inventory/adjustments", { branchId: shop.branchId, variantId, quantity, direction, note: "test", ...(expiryDate ? { expiryDate } : {}) });
  const list = async (days = 30) => (await api(shop, "get", `/inventory/expiring?days=${days}`)).body.data as { items: Array<{ id: string; left: number; daysLeft: number; expiryDate: string }>; expired: number };
  const onHand = async () => Number((await prisma.inventoryBalance.findFirstOrThrow({ where: { variantId } })).onHand);
  return { shop, variantId, move, list, onHand };
}

describe("expires soon", () => {
  it("needs no batch number, shows the soonest first and guesses that the oldest is sold first", async () => {
    const { move, list } = await shopWithBiscuits();
    expect((await move("IN", 10, day(5))).status).toBe(201);
    expect((await move("IN", 20, day(100))).status).toBe(201);
    expect((await list()).items).toMatchObject([{ left: 10, daysLeft: 5, expiryDate: day(5) }]);
    expect((await list(2)).items).toEqual([]);

    // 6 sold: from the old ones. 24 left, 20 of them new.
    expect((await move("OUT", 6)).status).toBe(201);
    expect((await list()).items).toMatchObject([{ left: 4 }]);
    // The old ones are gone: nothing to worry about.
    expect((await move("OUT", 4)).status).toBe(201);
    expect((await list()).items).toEqual([]);

    // The same date again, and one that is already over.
    expect((await move("IN", 3, day(100))).status).toBe(201);
    expect((await move("IN", 2, day(-1))).status).toBe(201);
    const { items, expired } = await list(120);
    expect(items).toMatchObject([{ left: 2, daysLeft: -1 }, { left: 23, daysLeft: 100 }]);
    expect(expired).toBe(1);
  });

  it("is still fine on the day itself", async () => {
    const { move, list } = await shopWithBiscuits();
    await move("IN", 1, day(0));
    expect(await list(0)).toMatchObject({ items: [{ daysLeft: 0 }], expired: 0 });
  });

  it("takes what is thrown away out of the stock, once; 'all sold' leaves the stock alone", async () => {
    const { shop, move, list, onHand } = await shopWithBiscuits();
    await move("IN", 10, day(1));
    await move("IN", 5, day(3));
    const [first, second] = (await list()).items;
    expect((await api(shop, "post", `/inventory/expiring/${first!.id}/clear`, { removed: 7 })).status).toBe(200);
    expect(await onHand()).toBe(8);
    expect((await api(shop, "post", `/inventory/expiring/${first!.id}/clear`, { removed: 7 })).status).toBe(409);
    expect(await onHand()).toBe(8);
    // More than there is: nothing changes, it stays on the list.
    expect((await api(shop, "post", `/inventory/expiring/${second!.id}/clear`, { removed: 50 })).status).toBe(400);
    expect((await list()).items).toHaveLength(1);
    expect((await api(shop, "post", `/inventory/expiring/${second!.id}/clear`, { removed: 0 })).status).toBe(200);
    expect(await onHand()).toBe(8);
    expect((await list()).items).toEqual([]);

    const other = await createShop(nextArea());
    expect((await api(other, "post", `/inventory/expiring/${second!.id}/clear`, { removed: 0 })).status).toBe(404);
  });

  it("dates what already stands on the shelf, and corrects a date", async () => {
    const { shop, variantId, move, list, onHand } = await shopWithBiscuits();
    const date = (expiryDate: string) => api(shop, "post", "/inventory/expiring", { branchId: shop.branchId, variantId, expiryDate });
    expect((await date(day(4))).status).toBe(400);
    await move("IN", 10);
    await move("IN", 5, day(9));
    expect((await date(day(4))).body.data).toEqual({ quantity: 10 });
    expect((await list()).items).toMatchObject([{ left: 10, daysLeft: 4 }, { left: 5, daysLeft: 9 }]);
    expect((await date(day(6))).body.data).toEqual({ quantity: 15 });
    expect((await list()).items).toMatchObject([{ left: 15, daysLeft: 6 }]);
    expect(await onHand()).toBe(15);
  });

  it("remembers the date typed on a purchase", async () => {
    const { shop, variantId, list } = await shopWithBiscuits();
    const purchase = await api(shop, "post", "/purchases", { branchId: shop.branchId, invoiceDate: day(0), items: [{ productId: (await prisma.productVariant.findUniqueOrThrow({ where: { id: variantId } })).productId, variantId, quantity: 12, unitCost: 20, expiryDate: day(20) }] });
    expect(purchase.status, JSON.stringify(purchase.body)).toBe(201);
    const posted = await api(shop, "post", `/purchases/${purchase.body.data.id}/post`);
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    expect((await list()).items).toMatchObject([{ left: 12, daysLeft: 20 }]);
  });
});
