/** Loose goods: 250 g, 500 g and 2 kg are filled from one heap, priced from the price of 1 kg. */
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { INTERNAL_TOKEN, areaMaker, asShop, createShop, type Shop } from "../helpers/goods-payment";

const area = areaMaker({ lat: 22.7196, lng: 75.8577 }); // Indore, this file only
const bridge = (shop: Shop, method: "get" | "post", path: string, body?: object) =>
  request(app)[method](`/api/internal/marketplace/organizations/${shop.organizationId}${path}`).set("x-internal-service-token", INTERNAL_TOKEN).send(body);

describe("loose goods", () => {
  let shop: Shop;
  let productId: string;
  let ids: Record<string, string>;
  const loose = (sizes: number[], unit = "KG") => asShop(shop).call("put", `/products/${productId}/loose-sizes`, { unit, sizes });
  const live = () => prisma.productVariant.findMany({ where: { productId, deletedAt: null }, include: { balances: true } });
  const stock = async () => Object.fromEntries((await live()).map((size) => [size.name, Number(size.balances[0]?.onHand ?? 0)]));
  const prices = async () => Object.fromEntries((await live()).map((size) => [size.name, Number(size.sellingPrice)]));
  const adjust = (variantId: string, quantity: number, direction: "IN" | "OUT") =>
    asShop(shop).call("post", "/inventory/adjustments", { branchId: shop.branchId, variantId, quantity, direction, note: "test" });
  const sell = async (items: Array<[string, number]>, extra: object = { handedOver: true }) =>
    asShop(shop).call("post", "/sales-orders", {
      branchId: shop.branchId, source: "WALK_IN", ...extra,
      items: items.map(([name, quantity]) => ({ productId, variantId: ids[name], quantity, unitPrice: 1 })),
    });

  beforeEach(async () => {
    shop = await createShop(area());
    const made = await asShop(shop).call("post", "/products", {
      name: "Loose Tomato", productType: "SIMPLE", skipAutoTranslate: true, foodType: "VEG",
      defaultVariant: { name: "Default", sku: "TOM", costPrice: 21, sellingPrice: 42, mrp: 50 },
    });
    productId = made.body.data.id;
    const saved = await loose([0.25, 0.5, 2]);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.data).toMatchObject({ hasVariants: true, productType: "VARIABLE", trackMethod: "WEIGHT" });
    ids = Object.fromEntries((await live()).map((size) => [size.name, size.id]));
    await adjust(ids["1 kg"]!, 5, "IN");
  });

  it("each size costs its part of a kilo, in whole rupees, and follows the kilo price", async () => {
    expect(await prices()).toEqual({ "250 g": 11, "500 g": 21, "1 kg": 42, "2 kg": 84 });
    await asShop(shop).call("patch", "/products/prices", { prices: [{ variantId: ids["1 kg"], sellingPrice: 30 }] });
    expect(await prices()).toEqual({ "250 g": 8, "500 g": 15, "1 kg": 30, "2 kg": 60 });
    await asShop(shop).call("patch", `/products/${productId}/variants/${ids["1 kg"]}`, { sellingPrice: 48 });
    expect(await prices()).toEqual({ "250 g": 12, "500 g": 24, "1 kg": 48, "2 kg": 96 });
    // Not one by one.
    expect((await asShop(shop).call("patch", "/products/prices", { prices: [{ variantId: ids["250 g"], sellingPrice: 5 }] })).body.data.refused).toHaveLength(1);
    expect((await asShop(shop).call("patch", `/products/${productId}/variants/${ids["250 g"]}`, { sellingPrice: 5 })).status).toBe(400);
    expect((await asShop(shop).call("patch", `/products/${productId}/variants/${ids["250 g"]}`, { sellingPrice: 12, imageUrl: "https://photos.test/a.jpg" })).status).toBe(200);
  });

  it("every size sold leaves the one heap, and comes back when the order is cancelled", async () => {
    expect(await stock()).toEqual({ "250 g": 20, "500 g": 10, "1 kg": 5, "2 kg": 2 });
    const sold = await sell([["250 g", 3], ["500 g", 1], ["2 kg", 1]]);
    expect(sold.status, JSON.stringify(sold.body)).toBe(201);
    expect(await stock()).toEqual({ "250 g": 7, "500 g": 3, "1 kg": 1.75, "2 kg": 0 });

    const order = (await sell([["250 g", 5]], {})).body.data;
    expect((await asShop(shop).call("post", `/sales-orders/${order.id}/confirm`, {})).status).toBe(200);
    expect(await stock()).toEqual({ "250 g": 2, "500 g": 1, "1 kg": 0.5, "2 kg": 0 });
    expect((await asShop(shop).call("post", `/sales-orders/${order.id}/cancel`, { reason: "changed mind" })).status).toBe(200);
    expect(await stock()).toEqual({ "250 g": 7, "500 g": 3, "1 kg": 1.75, "2 kg": 0 });
  });

  it("the counter sells any weight, also as so many rupees' worth", async () => {
    const sale = await asShop(shop).call("post", "/sales-orders", {
      branchId: shop.branchId, source: "WALK_IN", handedOver: true, paymentStatus: "PAID",
      items: [{ productId, variantId: ids["1 kg"], quantity: 0.4762 }],
    });
    expect(sale.status, JSON.stringify(sale.body)).toBe(201);
    expect(Number(sale.body.data.total)).toBe(20);
    expect((await stock())["1 kg"]).toBeCloseTo(4.5238, 6);
    expect((await stock())["500 g"]).toBe(9);
  });

  it("never sells more than the heap, whichever sizes are asked for", async () => {
    const tooMuch = await sell([["2 kg", 2], ["500 g", 3]]);
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.message).toContain("Not enough stock of Loose Tomato (1 kg)");
    expect(await stock()).toMatchObject({ "1 kg": 5 });

    const check = await bridge(shop, "post", "/availability-check", {
      branchId: shop.branchId,
      items: [{ productId, variantId: ids["2 kg"], quantity: 2 }, { productId, variantId: ids["500 g"], quantity: 3 }, { productId, variantId: ids["1 kg"], quantity: 1 }],
    });
    expect(check.body.data.items.map((item: { quantityAccepted: number; status: string }) => [item.quantityAccepted, item.status])).toEqual([
      [2, "VALID"], [2, "INSUFFICIENT_STOCK"], [0, "OUT_OF_STOCK"],
    ]);
  });

  it("customers see the sizes from small to large, each with what can still be filled", async () => {
    const { items } = (await bridge(shop, "get", `/catalog?branchId=${shop.branchId}&search=tomato`)).body.data;
    const tomato = items.find((item: { id: string }) => item.id === productId);
    expect(tomato).toMatchObject({ variantCount: 4, price: 42, availableQty: 5 });
    expect(tomato.variants.map((size: { name: string; price: number; stock: { availableQty: number } }) => [size.name, size.price, size.stock.availableQty])).toEqual([
      ["250 g", 11, 20], ["500 g", 21, 10], ["1 kg", 42, 5], ["2 kg", 84, 2],
    ]);
  });

  it("stock counted in any size lands on the heap, and is listed once", async () => {
    expect((await adjust(ids["500 g"]!, 2, "IN")).status).toBe(201);
    expect(await stock()).toMatchObject({ "1 kg": 6, "250 g": 24 });
    const { items } = (await asShop(shop).call("get", `/inventory/balances?productId=${productId}`)).body.data;
    expect(items.map((item: { variant: { name: string } }) => item.variant.name)).toEqual(["1 kg"]);
  });

  it("sizes can be taken off and put back, and the product made ordinary again", async () => {
    await loose([0.25, 0.1]);
    expect(await stock()).toEqual({ "100 g": 50, "250 g": 20, "1 kg": 5 });
    expect((await loose([0.5])).status).toBe(200);
    const again = await live();
    expect(again.find((size) => size.name === "500 g")!.id).toBe(ids["500 g"]);
    expect(await stock()).toEqual({ "500 g": 10, "1 kg": 5 });
    expect((await asShop(shop).call("delete", `/products/${productId}/variants/${ids["1 kg"]}`)).status).toBe(400);

    expect((await loose([])).body.data).toMatchObject({ hasVariants: false, productType: "SIMPLE" });
    expect(await stock()).toEqual({ "1 kg": 5 });
    expect((await loose([0.5], "L")).body.data.trackMethod).toBe("VOLUME");
    expect(Object.keys(await stock()).sort()).toEqual(["1 L", "500 ml"]);
  });

  it("not for a product with sizes of its own, and no silly sizes", async () => {
    const other = await asShop(shop).call("post", "/products", {
      name: "Shirt", productType: "VARIABLE", hasVariants: true, skipAutoTranslate: true,
      variants: [{ name: "S", sku: "S-1", costPrice: 1, sellingPrice: 2, isDefault: true }, { name: "M", sku: "M-1", costPrice: 1, sellingPrice: 2 }],
    });
    expect((await asShop(shop).call("put", `/products/${other.body.data.id}/loose-sizes`, { sizes: [0.5] })).status).toBe(400);
    expect((await loose([0])).status).toBe(400);
    expect((await loose([1000])).status).toBe(400);
  });

  it("reports count the heap once: what runs low, and what does not sell", async () => {
    await sell([["500 g", 9]]);
    const { items: suggestions } = (await asShop(shop).call("get", "/analytics/reorder-suggestions")).body.data;
    const mine = suggestions.filter((row: { productId: string }) => row.productId === productId);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ variantName: "1 kg", quantitySoldWindow: "4.5", onHand: "0.5" });
    const day = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
    const report = await asShop(shop).call("get", `/analytics/sales-report?from=${day}&to=${day}`);
    expect(report.status, JSON.stringify(report.body)).toBe(200);
    expect(JSON.stringify(report.body.data.notSelling)).not.toContain(productId);
  });
});
