/** The veg / non-veg mark and the extra photos, from the shop's product form to what a customer gets. */
import request from "supertest";
import { describe, expect, it } from "vitest";

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { INTERNAL_TOKEN, areaMaker, asShop, createShop, type Shop } from "../helpers/goods-payment";

const area = areaMaker({ lat: 26.9124, lng: 75.7873 }); // Jaipur, this file only
const save = (shop: Shop, id: string, body: object) => asShop(shop).call("patch", `/products/${id}`, body);
const create = (shop: Shop, name: string, extra: object = {}) =>
  asShop(shop).call("post", "/products", {
    name, productType: "SIMPLE", skipAutoTranslate: true, trackInventory: false,
    defaultVariant: { sku: `VEG-${Math.random().toString(36).slice(2)}`, costPrice: 10, sellingPrice: 20 }, ...extra,
  });
const catalog = async (shop: Shop, query = "") => {
  const response = await request(app)
    .get(`/api/internal/marketplace/organizations/${shop.organizationId}/catalog?branchId=${shop.branchId}&limit=50${query}`)
    .set("x-internal-service-token", INTERNAL_TOKEN);
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body.data.items as Array<{ id: string; name: string; foodType: string | null; photos: string[] }>;
};
const search = async (shop: Shop, text: string, vegOnly?: boolean) => {
  const response = await request(app).post("/api/internal/marketplace/search").set("x-internal-service-token", INTERNAL_TOKEN)
    .send({ shops: [{ organizationId: shop.organizationId, branchId: shop.branchId }], search: text, inStockOnly: false, vegOnly });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return (response.body.data.shops as Array<{ items: Array<{ name: string }> }>).flatMap((found) => found.items.map((item) => item.name)).sort();
};

describe("veg mark", () => {
  it("customers who want only veg get only what is marked veg", async () => {
    const shop = await createShop(area());
    await create(shop, "Paneer Roll", { foodType: "VEG" });
    await create(shop, "Egg Roll");
    await create(shop, "Mystery Roll");
    const names = async (query = "") => (await catalog(shop, query)).map((item) => item.name).filter((name) => name.endsWith("Roll")).sort();
    expect(await names()).toEqual(["Egg Roll", "Mystery Roll", "Paneer Roll"]);
    expect(await names("&vegOnly=true")).toEqual(["Paneer Roll"]);
    expect(await names("&vegOnly=false")).toEqual(["Egg Roll", "Mystery Roll", "Paneer Roll"]);
    expect(await search(shop, "roll")).toEqual(["Egg Roll", "Mystery Roll", "Paneer Roll"]);
    expect(await search(shop, "roll", true)).toEqual(["Paneer Roll"]);
    expect(Object.fromEntries((await catalog(shop)).map((item) => [item.name, item.foodType]))).toMatchObject({
      "Egg Roll": "NON_VEG", "Mystery Roll": null, "Paneer Roll": "VEG",
    });
  });

  it("the shop's word counts, but a green dot does not survive a new name with meat in it", async () => {
    const shop = await createShop(area());
    const { id, foodType } = (await create(shop, "Egg Shaped Chocolate", { foodType: "VEG" })).body.data;
    expect(foodType).toBe("VEG");
    expect((await save(shop, id, { imageUrl: "https://photos.test/a.jpg" })).body.data.foodType).toBe("VEG");
    expect((await save(shop, id, { name: "Chicken Nuggets" })).body.data.foodType).toBe("NON_VEG");
    expect((await save(shop, id, { foodType: null })).body.data.foodType).toBeNull();
    expect((await save(shop, id, { foodType: "MAYBE" })).status).toBe(400);
  });

  it("fresh vegetables are veg without anybody saying so", async () => {
    const shop = await createShop(area());
    const category = await prisma.category.create({ data: { organizationId: shop.organizationId, name: "Vegetables", slug: "vegetables" } });
    expect((await create(shop, "Tomato", { categoryId: category.id })).body.data.foodType).toBe("VEG");
    expect((await create(shop, "Seed Packet", { categoryId: category.id, foodType: null })).body.data.foodType).toBeNull();
  });
});

describe("several photos", () => {
  const url = (name: string) => `https://photos.test/${name}.jpg`;

  it("reach the customer with the main one first, each once", async () => {
    const shop = await createShop(area());
    const id = shop.productId;
    const photos = async () => (await catalog(shop)).find((item) => item.id === id)!.photos;
    await save(shop, id, { imageUrl: url("front") });
    expect(await photos()).toEqual([]);
    expect((await save(shop, id, { morePhotos: [url("back"), url("front"), url("label")] })).body.data.morePhotos).toHaveLength(3);
    expect(await photos()).toEqual([url("front"), url("back"), url("label")]);
    await save(shop, id, { morePhotos: [] });
    expect(await photos()).toEqual([]);
    expect((await save(shop, id, { morePhotos: Array.from({ length: 6 }, (_, n) => url(`p${n}`)) })).status).toBe(400);
    expect((await save(shop, id, { morePhotos: ["not a link"] })).status).toBe(400);
  });
});
