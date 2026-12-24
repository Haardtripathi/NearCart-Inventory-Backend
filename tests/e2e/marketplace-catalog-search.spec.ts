/**
 * What a customer types into a shop's search. The words used to be looked for as one piece, so
 * "Amul milk" found nothing in a shop that sells "Amul Taaza Toned Milk".
 */
import { beforeAll, describe, expect, it } from "vitest";
import request from "supertest";

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { getSuperAdminToken } from "../helpers/auth";
import { createOrgWithGeoBranch } from "../helpers/catalog";

const INTERNAL_TOKEN = process.env.MARKETPLACE_INTERNAL_TOKEN!;

describe("marketplace catalog search", () => {
  let organizationId: string;
  let branchId: string;

  beforeAll(async () => {
    ({ organizationId, branchId } = await createOrgWithGeoBranch(await getSuperAdminToken(), {
      latitude: 23.2599,
      longitude: 77.4126,
    }));
    const brand = await prisma.brand.create({ data: { organizationId, name: "Britannia", slug: "britannia-search" } });
    const category = await prisma.category.create({ data: { organizationId, name: "Biscuits", slug: "biscuits-search" } });
    const products = [
      { name: "Amul Taaza Toned Milk" },
      { name: "Amul Butter" },
      { name: "Cadbury Dairy Milk" },
      { name: "Good Day Cashew", brandId: brand.id, categoryId: category.id },
      { name: "Potato", hindi: "ताज़ा आलू" },
    ];
    for (const [index, { hindi, ...product }] of products.entries()) {
      await prisma.product.create({
        data: {
          ...product,
          organizationId,
          slug: `search-${index}`,
          productType: "SIMPLE",
          status: "ACTIVE",
          variants: {
            create: { organizationId, name: "Default", sku: `SEARCH-${index}`, costPrice: 10, sellingPrice: 20, isDefault: true },
          },
          ...(hindi ? { translations: { create: { language: "HI", name: hindi } } } : {}),
        },
      });
    }
  });

  async function search(text: string) {
    const response = await request(app)
      .get(`/api/internal/marketplace/organizations/${organizationId}/catalog`)
      .set("x-internal-service-token", INTERNAL_TOKEN)
      .query({ branchId, search: text });
    expect(response.status).toBe(200);
    return (response.body.data.items as Array<{ name: string }>).map((item) => item.name).sort();
  }

  it.each([
    ["Amul milk", ["Amul Taaza Toned Milk"]],
    ["  MILK   amul ", ["Amul Taaza Toned Milk"]],
    ["amul", ["Amul Butter", "Amul Taaza Toned Milk"]],
    ["milk", ["Amul Taaza Toned Milk", "Cadbury Dairy Milk"]],
    ["Dairy Milk", ["Cadbury Dairy Milk"]],
    ["amul biscuits", []],
    ["britannia", ["Good Day Cashew"]],
    ["britannia biscuits", ["Good Day Cashew"]],
    ["आलू", ["Potato"]],
    ["aloo", ["Potato"]],
    ["batata 1 kg", ["Potato"]],
    ["बटाकाx", []],
    ["બટાકા", ["Potato"]],
    ["amul doodh", ["Amul Taaza Toned Milk"]],
    ["makhan", ["Amul Butter"]],
    ["goodday", ["Good Day Cashew"]],
    ["biskut", ["Good Day Cashew"]],
    ["%", []],
  ])("finds the right products for %s", async (text, expected) => {
    expect(await search(text)).toEqual(expected);
  });

  it("lists the thing itself first, and pages without losing or repeating anything", async () => {
    const page = async (number: number) => {
      const response = await request(app)
        .get(`/api/internal/marketplace/organizations/${organizationId}/catalog`)
        .set("x-internal-service-token", INTERNAL_TOKEN)
        .query({ branchId, search: "milk", limit: 1, page: number });
      return { total: response.body.data.pagination.totalItems, names: response.body.data.items.map((item: { name: string }) => item.name) };
    };
    expect((await page(1)).total).toBe(2);
    expect([...(await page(1)).names, ...(await page(2)).names].sort()).toEqual(["Amul Taaza Toned Milk", "Cadbury Dairy Milk"]);
    expect(await page(3)).toEqual({ total: 2, names: [] });
  });
});

describe("search over many shops at once", () => {
  type Shop = { organizationId: string; branchId: string };
  let dairy: Shop;
  let kirana: Shop;
  let secondBranch: Shop;
  let closed: Shop;

  async function addProduct(shop: Shop, name: string, extra: { category?: string; stock?: number; price?: number; masterCatalogItemId?: string } = {}) {
    const slug = `many-${Math.random().toString(36).slice(2)}`;
    const category = extra.category ? await prisma.category.create({ data: { organizationId: shop.organizationId, name: extra.category, slug: `c-${slug}` } }) : null;
    return prisma.product.create({
      data: {
        organizationId: shop.organizationId, name, slug, productType: "SIMPLE", status: "ACTIVE", categoryId: category?.id, masterCatalogItemId: extra.masterCatalogItemId,
        variants: { create: { organizationId: shop.organizationId, name: "Default", sku: slug, costPrice: 10, sellingPrice: extra.price ?? 20, isDefault: true } },
      },
      include: { variants: true },
    }).then(async (product) => {
      await setStock(shop, product, extra.stock ?? 5);
      return product;
    });
  }
  const setStock = (shop: Shop, product: { id: string; variants: Array<{ id: string }> }, onHand: number) =>
    prisma.inventoryBalance.create({
      data: { organizationId: shop.organizationId, branchId: shop.branchId, productId: product.id, variantId: product.variants[0]!.id, onHand },
    });

  beforeAll(async () => {
    const token = await getSuperAdminToken();
    const place = { latitude: 23.2599, longitude: 77.4126 };
    [dairy, kirana, closed] = [await createOrgWithGeoBranch(token, place), await createOrgWithGeoBranch(token, place), await createOrgWithGeoBranch(token, place)];
    const branch = await prisma.branch.findUniqueOrThrow({ where: { id: dairy.branchId } });
    const { id } = await prisma.branch.create({ data: { organizationId: dairy.organizationId, code: "B2", name: "Second", type: branch.type } });
    secondBranch = { organizationId: dairy.organizationId, branchId: id };

    const milk = await addProduct(dairy, "Amul Taaza", { category: "Milk", stock: 3 });
    await setStock(secondBranch, milk, 0);
    await addProduct(dairy, "Cadbury Dairy Milk Silk", { category: "Chocolates" });
    await addProduct(dairy, "Free Milk Sample", { price: 0 });
    await addProduct(kirana, "Nandini Toned Milk", { stock: 0 });
    await addProduct(kirana, "Dettol Soap", { category: "Bath Soap" });
    await addProduct(kirana, "Savlon Cream", { category: "Antiseptic" });
    await addProduct(kirana, "Tata Chana Dal");
    await addProduct(kirana, "Colgate MaxFresh");
    await addProduct(closed, "Closed Shop Milk");
    await prisma.organization.update({ where: { id: closed.organizationId }, data: { status: "SUSPENDED" } });
  });

  async function searchAll(search: string, body: Record<string, unknown> = {}) {
    const response = await request(app)
      .post("/api/internal/marketplace/search")
      .set("x-internal-service-token", INTERNAL_TOKEN)
      .send({ shops: [dairy, kirana, closed], search, ...body });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const { shops, correctedSearch } = response.body.data as {
      correctedSearch: string | null;
      shops: Array<Shop & { totalItems: number; items: Array<{ name: string; price: number; availableQty: number; category: { name: string } | null }> }>;
    };
    return { correctedSearch, shops, names: (shop: Shop) => shops.find(({ branchId }) => branchId === shop.branchId)?.items.map(({ name }) => name) };
  }

  it("needs the internal token", async () => {
    expect((await request(app).post("/api/internal/marketplace/search").send({ shops: [dairy], search: "milk" })).status).toBe(403);
  });

  it("answers for every open shop, the thing itself first, only what is priced and in stock", async () => {
    const answer = await searchAll("doodh");
    expect(answer.names(dairy)).toEqual(["Amul Taaza", "Cadbury Dairy Milk Silk"]);
    expect(answer.names(kirana)).toEqual([]);
    // A suspended shop is left out, so NearCart can tell it from a shop without milk.
    expect(answer.names(closed)).toBeUndefined();
    expect(answer.shops.find(({ branchId }) => branchId === dairy.branchId)).toMatchObject({
      totalItems: 2,
      items: [{ price: 20, availableQty: 3, category: { name: "Milk" } }, {}],
    });
    expect((await searchAll("doodh", { inStockOnly: false })).names(kirana)).toEqual(["Nandini Toned Milk"]);
  });

  it("keeps the stock of two branches of one shop apart", async () => {
    const answer = await searchAll("taaza", { shops: [dairy, secondBranch], inStockOnly: false });
    expect(answer.shops.map(({ items }) => items[0]?.availableQty).sort()).toEqual([0, 3]);
    expect((await searchAll("taaza", { shops: [dairy, secondBranch] })).names(secondBranch)).toEqual([]);
  });

  it("lists what was typed before other words for it, and never matches a word by its first letters only", async () => {
    expect((await searchAll("dettol")).names(kirana)).toEqual(["Dettol Soap", "Savlon Cream"]);
    // "chai" also means "cha", which must not find "Chana".
    expect((await searchAll("chai")).names(kirana)).toEqual([]);
  });

  it("puts a typing slip right only when nothing matches, and says so", async () => {
    expect(await searchAll("colgte")).toMatchObject({ correctedSearch: "colgate" });
    expect((await searchAll("colgte")).names(kirana)).toEqual(["Colgate MaxFresh"]);
    expect(await searchAll("milk")).toMatchObject({ correctedSearch: null });
    expect(await searchAll("qwertyuiop")).toMatchObject({ correctedSearch: null });
  });

  it("caps each shop but still counts everything it has", async () => {
    const answer = await searchAll("milk", { limitPerShop: 1 });
    expect(answer.names(dairy)).toEqual(["Amul Taaza"]);
    expect(answer.shops.find(({ branchId }) => branchId === dairy.branchId)!.totalItems).toBe(2);
  });
});
