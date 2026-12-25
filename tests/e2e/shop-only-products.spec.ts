/** "Only in my shop": the product stays in the shop's stock and at the counter, NearCart customers never see it. */
import request from "supertest";
import { describe, expect, it } from "vitest";

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { INTERNAL_TOKEN, areaMaker, asShop, createShop, pushOrder, row, type Shop } from "../helpers/goods-payment";
import { createTestVariant } from "../helpers/catalog";

const area = areaMaker({ lat: 17.385, lng: 78.4867 }); // Hyderabad, this file only
const bridge = (shop: Shop, method: "get" | "post", path: string, body?: object) =>
  request(app)[method](`/api/internal/marketplace/organizations/${shop.organizationId}${path}`).set("x-internal-service-token", INTERNAL_TOKEN).send(body);
const seen = async (shop: Shop, search = "") =>
  (await bridge(shop, "get", `/catalog?branchId=${shop.branchId}&limit=50${search}`)).body.data.items.map((item: { id: string }) => item.id);
const save = (shop: Shop, id: string, body: object) => asShop(shop).call("patch", `/products/${id}`, body);

describe("products a shop sells only at its counter", () => {
  it("are nowhere on NearCart, and back when the shop changes its mind", async () => {
    const shop = await createShop(area());
    const id = shop.productId;
    const { name } = await prisma.product.findUniqueOrThrow({ where: { id } });
    expect(await seen(shop)).toEqual([id]);

    const saved = await save(shop, id, { shopOnly: true });
    expect(saved.body.data).toMatchObject({ shopOnly: true, notSoldOnline: null, status: "ACTIVE" });
    expect(await seen(shop)).toEqual([]);
    expect(await seen(shop, `&search=${encodeURIComponent(name)}`)).toEqual([]);
    expect((await bridge(shop, "get", `/catalog/${id}?branchId=${shop.branchId}`)).status).toBe(404);
    const check = await bridge(shop, "post", "/availability-check", { branchId: shop.branchId, items: [{ productId: id, quantity: 1 }] });
    expect(check.body.data.items[0]).toMatchObject({ status: "NOT_FOUND", quantityAccepted: 0 });
    // Still the shop's own product.
    expect((await asShop(shop).call("get", `/products/${id}`)).body.data.shopOnly).toBe(true);

    await save(shop, id, { shopOnly: false });
    expect(await seen(shop)).toEqual([id]);
  });

  it("tobacco and alcohol always are, whatever the shop chooses", async () => {
    const shop = await createShop(area());
    const id = shop.productId;
    const saved = await save(shop, id, { name: "Gold Flake Kings Cigarettes", shopOnly: false });
    expect(saved.body.data).toMatchObject({ shopOnly: true, notSoldOnline: "TOBACCO" });
    expect((await save(shop, id, { shopOnly: false })).body.data.shopOnly).toBe(true);
    expect(await seen(shop)).toEqual([]);

    const created = await asShop(shop).call("post", "/products", {
      name: "Kingfisher Strong Beer 650 ml", productType: "SIMPLE", skipAutoTranslate: true,
      defaultVariant: { sku: `BEER-${Date.now()}`, costPrice: 90, sellingPrice: 120 },
    });
    expect(created.body.data).toMatchObject({ shopOnly: true, notSoldOnline: "ALCOHOL" });
  });

  it("can't be offered to a customer instead of something else", async () => {
    const shop = await createShop(area());
    const other = await createTestVariant(shop.token, shop.organizationId);
    const { id } = await pushOrder(shop);
    const [item] = await prisma.salesOrderItem.findMany({ where: { salesOrderId: id } });
    const { name } = await prisma.product.findUniqueOrThrow({ where: { id: other.productId } });
    const offers = async () =>
      ((await asShop(shop).call("get", `/sales-orders/${id}/items/${item!.id}/replacements?search=${encodeURIComponent(name)}`)).body.data.items as Array<{ productId: string }>).map((offer) => offer.productId);
    await prisma.product.update({ where: { id: other.productId }, data: { trackInventory: false } });
    expect(await offers()).toContain(other.productId);
    await save(shop, other.productId, { shopOnly: true });
    expect(await offers()).not.toContain(other.productId);
    expect((await row(id)).status).toBe("PENDING");
  });
});
