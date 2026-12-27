/** Small everyday things found while going through 173 scenarios on 27 December 2026. */
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";

import { app } from "../../src/app";
import { INTERNAL_TOKEN, areaMaker, asShop, createShop, type Shop } from "../helpers/goods-payment";

const area = areaMaker({ lat: 26.9124, lng: 75.7873 }); // Jaipur, this file only
let shop: Shop;
let count = 0;

const add = (name: string, price: number | string = 20) =>
  asShop(shop).call("post", "/products", {
    name, productType: "SIMPLE", skipAutoTranslate: true,
    defaultVariant: { sku: `EVERYDAY-${(count += 1)}`, costPrice: 10, sellingPrice: price },
  });

beforeAll(async () => {
  shop = await createShop(area());
});

describe("names", () => {
  it("a shop can have many products named without a Latin letter", async () => {
    for (const name of ["चीनी", "आटा", "દૂધ", "🥛"]) expect((await add(name)).status, name).toBe(201);
    const again = await add("चीनी");
    expect([again.status, again.body.message]).toEqual([409, 'You already have a product called "चीनी"']);
  });

  it("the name of a deleted product can be used again", async () => {
    const first = await add("Winter Jaggery");
    expect((await asShop(shop).call("delete", `/products/${first.body.data.id}`)).status).toBe(200);
    expect((await add("Winter Jaggery")).status).toBe(201);
    expect((await add("winter jaggery ")).status).toBe(409);
  });

  it("the same goes for categories and brands", async () => {
    for (const kind of ["categories", "brands"]) {
      for (const name of ["मसाला", "દાળ"]) expect((await asShop(shop).call("post", `/${kind}`, { name })).status, `${kind} ${name}`).toBe(201);
      expect((await asShop(shop).call("post", `/${kind}`, { name: "मसाला" })).status).toBe(409);
    }
  });
});

describe("prices and phone", () => {
  it("a price is kept in whole paise", async () => {
    const made = await add("Three Decimals", 10.999);
    expect(made.status).toBe(201);
    expect(Number(made.body.data.variants[0].sellingPrice)).toBe(11);
  });

  it("a branch phone must be a number people can call", async () => {
    const save = (phone: string) => asShop(shop).call("patch", `/branches/${shop.branchId}`, { phone });
    for (const phone of ["call me", "12345", "98250 0009x"]) expect((await save(phone)).status, phone).toBe(400);
    for (const phone of ["98250 00099", "079-26861234", "+919825000099"]) expect((await save(phone)).status, phone).toBe(200);
  });
});

describe("the same item in two lines of one cart", () => {
  it("counts together against the stock and the limit per order", async () => {
    const made = await add("Two Lines");
    const product = made.body.data;
    const variantId = product.variants[0].id;
    await asShop(shop).call("post", "/inventory/adjustments", { branchId: shop.branchId, variantId, quantity: 6, direction: "IN", note: "test" });
    const check = async (...quantities: number[]) => {
      const reply = await request(app)
        .post(`/api/internal/marketplace/organizations/${shop.organizationId}/availability-check`)
        .set("x-internal-service-token", INTERNAL_TOKEN)
        .send({ branchId: shop.branchId, items: quantities.map((quantity) => ({ productId: product.id, variantId, quantity })) });
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
      return reply.body.data.items.map((item: { quantityAccepted: number; status: string }) => [item.quantityAccepted, item.status]);
    };

    expect(await check(4, 2)).toEqual([[4, "VALID"], [2, "VALID"]]);
    expect(await check(6, 2)).toEqual([[6, "VALID"], [0, "OUT_OF_STOCK"]]);
    expect(await check(4, 3)).toEqual([[4, "VALID"], [2, "INSUFFICIENT_STOCK"]]);
    await asShop(shop).call("patch", `/products/${product.id}`, { maxPerOrder: 3 });
    expect(await check(2, 2)).toEqual([[2, "VALID"], [1, "INSUFFICIENT_STOCK"]]);
  });
});
