/** "Customers are asking for" (modules/analytics/wanted.service.ts). NearCart itself is a fake `fetch`. */
import request from "supertest";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/config/prisma";
import { buildMasterItemSearchText } from "../../src/utils/masterCatalog";
import { createTestVariant } from "../helpers/catalog";
import { addMember, createShop, type Shop } from "../helpers/goods-payment";
import { uniqueSuffix } from "../helpers/ids";

const realNearCartUrl = env.NEARCART_SERVICE_URL;
const tag = uniqueSuffix().replace(/\W/g, "").toLowerCase();
const lastSearchedAt = "2026-12-24T10:00:00.000Z";

let shop: Shop;
let industryId: string;
let demand: { days: number; searches: unknown[]; waiting: unknown[] };
let asked: URL[] = [];
let answer = 200;

async function catalogItem(name: string, options: { industryId?: string; isActive?: boolean } = {}) {
  const code = `${name}-${uniqueSuffix()}`;
  return prisma.masterCatalogItem.create({
    data: {
      industryId: options.industryId ?? industryId,
      code,
      slug: code,
      canonicalName: `${name} ${tag}`,
      productType: "SIMPLE",
      defaultTrackMethod: "PIECE",
      isActive: options.isActive ?? true,
      searchText: buildMasterItemSearchText({ canonicalName: `${name} ${tag}`, code, slug: code }),
      translations: { create: [{ language: "EN", name: `${name} ${tag}` }] },
    },
  });
}

const search = (term: string, customers = 1) => ({ term: `${term} ${tag}`, customers, lastSearchedAt });
const wanted = (token = shop.token, query: Record<string, string> = {}) =>
  request(app).get("/api/analytics/wanted").query(query).set("Authorization", `Bearer ${token}`).set("x-organization-id", shop.organizationId);

beforeAll(async () => {
  shop = await createShop({ lat: 15.4989, lng: 73.8278 });
  industryId = (await prisma.organizationIndustryConfig.findFirstOrThrow({ where: { organizationId: shop.organizationId } })).industryId;
});

beforeEach(() => {
  env.NEARCART_SERVICE_URL = "http://nearcart.test";
  demand = { days: 30, searches: [], waiting: [] };
  asked = [];
  answer = 200;
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (!String(url).startsWith("http://nearcart.test")) return realFetch(url, init);
    asked.push(new URL(String(url)));
    return new Response(JSON.stringify({ item: demand }), { status: answer });
  });
});

afterEach(() => {
  env.NEARCART_SERVICE_URL = realNearCartUrl;
  vi.restoreAllMocks();
});

describe("what customers search for and nobody near them has", () => {
  it("shows the shop catalog items it could add, and nothing else", async () => {
    const candle = await catalogItem("Candle");
    const pickle = await catalogItem("Pickle");
    await catalogItem("Torch", { isActive: false });
    const elsewhere = await prisma.industry.create({ data: { code: `other_${tag}`, name: "Other", defaultFeatures: {} } });
    await catalogItem("Hammer", { industryId: elsewhere.id });
    demand.searches = [search("candle", 4), search("candl", 2), search("pickle", 1), search("torch"), search("hammer"), search("rude word")];

    const { status, body } = await wanted();
    expect(status).toBe(200);
    expect(body.data.days).toBe(30);
    expect(body.data.searches).toEqual([
      { ...search("candle", 4), items: [{ id: candle.id, industryId, name: `Candle ${tag}`, imageUrl: null }] },
      { ...search("pickle", 1), items: [{ id: pickle.id, industryId, name: `Pickle ${tag}`, imageUrl: null }] },
    ]);
  });

  it("looks at every kind of shop when this one never said what it is", async () => {
    const kinds = await prisma.organizationIndustryConfig.findMany({ where: { organizationId: shop.organizationId } });
    await prisma.organizationIndustryConfig.deleteMany({ where: { organizationId: shop.organizationId } });
    demand.searches = [search("hammer")];
    const found = (await wanted()).body.data.searches;
    await prisma.organizationIndustryConfig.createMany({ data: kinds.map(({ organizationId, industryId: kind, isPrimary }) => ({ organizationId, industryId: kind, isPrimary, enabledFeatures: {} })) });
    expect(found).toHaveLength(1);
  });

  it("leaves out what the shop has put on its shelf since", async () => {
    const soap = await catalogItem("Soap");
    demand.searches = [search("soap", 3)];
    expect((await wanted()).body.data.searches).toHaveLength(1);

    const { productId } = await createTestVariant(shop.token, shop.organizationId);
    await prisma.product.update({ where: { id: productId }, data: { masterCatalogItemId: soap.id } });
    expect((await wanted()).body.data.searches).toEqual([]);
  });
});

describe("the shop's own sold-out items", () => {
  it("come with the number of customers waiting, until they are back in stock", async () => {
    const item = await createTestVariant(shop.token, shop.organizationId);
    const balance = await prisma.inventoryBalance.upsert({
      where: { organizationId_branchId_variantId: { organizationId: shop.organizationId, branchId: shop.branchId, variantId: item.variantId } },
      update: { onHand: 2, reserved: 2 },
      create: { organizationId: shop.organizationId, branchId: shop.branchId, ...item, onHand: 2, reserved: 2 },
    });
    demand.waiting = [{ ...item, customers: 3 }, { productId: "gone", variantId: "gone", customers: 9 }];
    const waiting = (await wanted()).body.data.waiting;
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({ ...item, customers: 3 });
    expect(waiting[0].productName).toBeTruthy();

    await prisma.inventoryBalance.update({ where: { id: balance.id }, data: { onHand: 5 } });
    expect((await wanted()).body.data.waiting).toEqual([]);
  });
});

describe("asking NearCart", () => {
  it("only asks about the branches this person may see", async () => {
    await wanted();
    expect(asked[0]!.searchParams.get("organizationId")).toBe(shop.organizationId);
    expect(asked[0]!.searchParams.has("branchIds")).toBe(false);

    const { token } = await addMember(shop, "STAFF", { scope: "SELECTED", branchIds: [shop.branchId] });
    await wanted(token);
    expect(asked[1]!.searchParams.get("branchIds")).toBe(shop.branchId);
    expect((await wanted(token, { branchId: "another-branch" })).status).toBe(403);
    expect(asked).toHaveLength(2);
  });

  it("says so when NearCart can't be reached", async () => {
    answer = 500;
    expect((await wanted()).status).toBe(503);
  });
});
