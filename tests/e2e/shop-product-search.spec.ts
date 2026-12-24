import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";

import { app } from "../../src/app";
import { createShop, type Shop } from "../helpers/goods-payment";

let shop: Shop;
const barcode = `89${Date.now()}`;

const call = (path: string, query: Record<string, string>) =>
  request(app).get(path).query(query).set("Authorization", `Bearer ${shop.token}`).set("x-organization-id", shop.organizationId);

const find = async (search: string, more: Record<string, string> = {}) => {
  const response = await call("/api/products", { search, page: "1", limit: "20", ...more });
  expect(response.status).toBe(200);
  return response.body.data as { items: Array<{ name: string }>; pagination: { totalItems: number } };
};
const names = async (search: string, more?: Record<string, string>) => (await find(search, more)).items.map((item) => item.name);

beforeAll(async () => {
  shop = await createShop({ lat: 11.2588, lng: 75.7804 });
  const products = [
    { name: "India Gate Basmati Rice", sku: "RICE-1", barcode },
    { name: "Tata Salt", sku: "SALT-1" },
    { name: "Tata Tea Premium", sku: "TEA-1" },
    { name: "Steak Knife", sku: "KNIFE-1" },
    { name: "Old Rice Flour", sku: "FLOUR-1", status: "INACTIVE" },
  ];
  for (const { name, sku, barcode: code, status } of products) {
    const response = await request(app).post("/api/products").set("Authorization", `Bearer ${shop.token}`).set("x-organization-id", shop.organizationId)
      .send({ name, productType: "SIMPLE", ...(status ? { status } : {}), defaultVariant: { sku: `${sku}-${barcode}`, costPrice: 10, sellingPrice: 25, ...(code ? { barcode: code } : {}) } });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
  }
});

describe("a shop searching its own products", () => {
  it("understands everyday words, any order and pack sizes", async () => {
    expect((await names("chawal"))[0]).toBe("India Gate Basmati Rice");
    expect(await names("chai")).toEqual(["Tata Tea Premium"]);
    expect(await names("salt tata 1kg")).toEqual(["Tata Salt"]);
  });

  it("finds a piece of a barcode or SKU, also in capitals", async () => {
    expect(await names(barcode)).toContain("India Gate Basmati Rice");
    expect((await names(barcode))[0]).toBe("India Gate Basmati Rice");
    expect(await names("knife-1")).toEqual(["Steak Knife"]);
    expect(await names("salt-1-89")).toEqual(["Tata Salt"]);
  });

  it("still shows hidden products, keeps the filters, and pages through", async () => {
    expect(await names("rice")).toEqual(["India Gate Basmati Rice", "Old Rice Flour"]);
    expect(await names("rice", { status: "INACTIVE" })).toEqual(["Old Rice Flour"]);
    const second = await find("rice", { page: "2", limit: "1" });
    expect(second.items.map((item) => item.name)).toEqual(["Old Rice Flour"]);
    expect(second.pagination.totalItems).toBe(2);
    expect(await names("%")).toEqual([]);
    expect(await names("nothing like this")).toEqual([]);
  });

  it("works the same in the stock list", async () => {
    const [product] = (await find("chawal")).items as unknown as Array<{ id: string; variants: Array<{ id: string }> }>;
    const adjusted = await request(app).post("/api/inventory/adjustments").set("Authorization", `Bearer ${shop.token}`).set("x-organization-id", shop.organizationId)
      .send({ branchId: shop.branchId, variantId: product!.variants[0]!.id, quantity: 5, direction: "IN", note: "Counted" });
    expect(adjusted.status, JSON.stringify(adjusted.body)).toBeLessThan(300);
    const stock = async (search: string) => (await call("/api/inventory/balances", { search, page: "1", limit: "20" })).body.data.items.map((row: { product: { name: string } }) => row.product.name);
    expect(await stock("chawal")).toEqual(["India Gate Basmati Rice"]);
    expect(await stock(barcode.slice(2, 9))).toEqual(["India Gate Basmati Rice"]);
    expect(await stock("chai")).toEqual([]);
    const history = (await call("/api/inventory/ledger", { search: "chawal", page: "1", limit: "20" })).body.data.items;
    expect(history).toHaveLength(1);
  });
});
