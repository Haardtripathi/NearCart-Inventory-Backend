import { createClient } from "@libsql/client";
import bcrypt from "bcrypt";
import request from "supertest";
import { beforeAll, describe, expect, it, vi } from "vitest";

// Every statement is a round trip to the remote database in production, so the spec counts them.
const database = vi.hoisted(() => ({ statements: 0 }));

vi.mock("@prisma/adapter-libsql", async (original) => {
  const actual = await original<typeof import("@prisma/adapter-libsql")>();
  type Runner = { execute: (query: unknown) => Promise<unknown>; transaction?: (mode: string) => Promise<Runner> };

  function count(runner: Runner) {
    const execute = runner.execute.bind(runner);
    runner.execute = (query) => {
      database.statements += 1;
      return execute(query);
    };
    return runner;
  }

  class CountingPrismaLibSql extends actual.PrismaLibSql {
    async connect() {
      const adapter = await super.connect();
      const client = count((adapter as unknown as { client: Runner }).client);
      const transaction = client.transaction!.bind(client);
      client.transaction = async (mode) => count(await transaction(mode));
      return adapter;
    }
  }

  return { ...actual, PrismaLibSql: CountingPrismaLibSql };
});

import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/config/prisma";
import { buildMasterItemSearchText } from "../../src/utils/masterCatalog";
import { slugify } from "../../src/utils/slug";
import { getSuperAdminToken } from "../helpers/auth";
import { uniqueSuffix } from "../helpers/ids";

type Role = "ORG_ADMIN" | "MANAGER" | "STAFF";

interface SizeSeed {
  code: string;
  name: string;
  barcode?: string;
  mrp?: number;
  photo?: string;
  isDefault?: boolean;
  isActive?: boolean;
}

interface ItemSeed {
  name: string;
  brand?: string;
  categoryId?: string;
  taxCode?: string;
  photo?: string;
  isActive?: boolean;
  sizes?: SizeSeed[];
  brandNames?: Record<string, string>;
}

interface Shop {
  organizationId: string;
  branchId: string;
  userId: string;
  headers: Record<string, string>;
}

interface CartResult {
  masterItemId: string;
  variantTemplateId: string | null;
  status: string;
  productId: string | null;
  variantId: string | null;
  reason: string | null;
}

const PASSWORD = "CartPass123!";
// In every name, code and slug, so this spec never meets another spec's catalog.
const tag = uniqueSuffix();
let industryId: string;
let dairyId: string;
let milkId: string;
let codeCounter = 0;

/** A valid-looking barcode nobody else in this run uses. */
function nextBarcode() {
  codeCounter += 1;
  return `890${tag.replace(/\D/g, "").padEnd(5, "7").slice(0, 5)}${String(codeCounter).padStart(5, "0")}`;
}

async function createIndustry(name: string) {
  const code = `${name}_${uniqueSuffix()}`;
  return prisma.industry.create({ data: { code, name: code, defaultFeatures: {} } });
}

async function createCategory(industry: string, name: string, parentId: string | null = null, isActive = true) {
  const slug = `${slugify(name)}-${tag}`;
  return prisma.masterCatalogCategory.create({
    data: {
      industryId: industry,
      parentId,
      code: slug,
      slug,
      isActive,
      translations: { create: [{ language: "EN", name }, { language: "HI", name: `${name} हिंदी` }] },
    },
  });
}

async function createItem(seed: ItemSeed, industry = industryId) {
  const code = `${slugify(seed.name)}-${uniqueSuffix()}`;
  const item = await prisma.masterCatalogItem.create({
    data: {
      industryId: industry,
      masterCategoryId: seed.categoryId ?? null,
      code,
      slug: code,
      canonicalName: seed.name,
      productType: "SIMPLE",
      defaultTrackMethod: "PIECE",
      defaultUnitCode: "pcs",
      defaultBrandName: seed.brand ?? null,
      defaultTaxCode: seed.taxCode ?? null,
      defaultImageUrl: seed.photo ?? null,
      hasVariants: Boolean(seed.sizes?.length),
      isActive: seed.isActive ?? true,
      metadata: seed.brandNames ? { brand: { code: "b", names: seed.brandNames, logo: "https://img.test/logo.png" } } : undefined,
      searchText: buildMasterItemSearchText({
        canonicalName: seed.name,
        code,
        slug: code,
        brandName: seed.brand,
        barcodes: seed.sizes?.map((size) => size.barcode),
      }),
      translations: { create: [{ language: "EN", name: seed.name }, { language: "HI", name: `${seed.name} हिंदी` }] },
      variantTemplates: {
        create: (seed.sizes ?? []).map((size, index) => ({
          code: size.code,
          name: size.name,
          barcode: size.barcode ?? null,
          defaultMrp: size.mrp ?? null,
          defaultSellingPrice: size.mrp ?? null,
          isDefault: size.isDefault ?? index === 0,
          isActive: size.isActive ?? true,
          sortOrder: index,
          attributes: { size: size.name },
          metadata: size.photo ? { photo: { url: size.photo } } : undefined,
          translations: { create: [{ language: "EN", name: size.name }] },
        })),
      },
    },
    include: { variantTemplates: { orderBy: { sortOrder: "asc" } } },
  });
  return item;
}

async function addMember(organizationId: string, role: Role, branchAccess?: unknown) {
  const email = `cart-${role}-${uniqueSuffix()}@nearcart-inventory.test`.toLowerCase();
  const user = await prisma.user.create({
    data: { fullName: `Cart ${role}`, email, passwordHash: await bcrypt.hash(PASSWORD, 4), emailVerified: true, isActive: true },
  });
  await prisma.organizationMembership.create({
    data: {
      userId: user.id,
      organizationId,
      role,
      status: "ACTIVE",
      isDefault: true,
      acceptedAt: new Date(),
      ...(branchAccess === undefined ? {} : { branchAccess: branchAccess as object }),
    },
  });
  const login = await request(app).post("/api/auth/login").send({ email, password: PASSWORD });
  expect(login.status).toBe(200);
  return {
    userId: user.id,
    headers: { Authorization: `Bearer ${login.body.data.token}`, "x-organization-id": organizationId },
  };
}

/** A shop as the demo shops are: no kind of shop (industry) chosen, nothing copied from the catalog. */
async function createShop(): Promise<Shop> {
  const suffix = uniqueSuffix();
  const organization = await prisma.organization.create({
    data: { name: `Cart Shop ${suffix}`, slug: `cart-shop-${suffix}`, enabledLanguages: ["EN", "HI", "GU"] },
  });
  const branch = await prisma.branch.create({
    data: { organizationId: organization.id, code: `C${suffix}`, name: "Main", type: "STORE" },
  });
  return { organizationId: organization.id, branchId: branch.id, ...(await addMember(organization.id, "MANAGER")) };
}

function addToShop(shop: Pick<Shop, "branchId" | "headers">, lines: unknown[]) {
  return request(app)
    .post("/api/master-catalog/cart/import")
    .set(shop.headers)
    .send({ branchId: shop.branchId, lines });
}

function browse(shop: Pick<Shop, "headers">, query: Record<string, unknown>) {
  return request(app).get("/api/master-catalog/items").set(shop.headers).query({ industryId, ...query });
}

async function onHand(variantId: string) {
  const balances = await prisma.inventoryBalance.findMany({ where: { variantId } });
  return balances.map((balance) => Number(balance.onHand));
}

beforeAll(async () => {
  await prisma.unit.upsert({
    where: { id: "unit-pcs-catalog-cart" },
    update: {},
    create: { id: "unit-pcs-catalog-cart", code: "pcs", name: "Pieces", isSystem: true, allowsDecimal: false },
  });
  industryId = (await createIndustry("cart_grocery")).id;
  dairyId = (await createCategory(industryId, "Dairy")).id;
  milkId = (await createCategory(industryId, "Milk", dairyId)).id;
});

describe("adding a catalog cart to a shop", () => {
  it("adds 200 products with price, stock, category, brand and photo in a few statements", async () => {
    const shop = await createShop();
    await prisma.taxRate.create({ data: { organizationId: shop.organizationId, code: "GST5", name: "GST 5%", rate: 5 } });
    const items = [];
    for (let index = 0; index < 200; index += 1) {
      items.push(
        await createItem({
          name: `Bulk Item ${index} ${tag}`,
          brand: `Bulk Brand ${index % 40} ${tag}`,
          brandNames: { HI: `ब्रांड ${index % 40}` },
          categoryId: index % 2 ? milkId : dairyId,
          taxCode: "GST5",
          photo: `https://img.test/${index}.jpg`,
          sizes: [{ code: "500g", name: "500 g", barcode: nextBarcode(), mrp: 30, ...(index === 0 ? { photo: "https://img.test/size.jpg" } : {}) }],
        }),
      );
    }
    const lines = items.map((item, index) => ({
      masterItemId: item.id,
      variantTemplateId: item.variantTemplates[0]!.id,
      sellingPrice: 28.5,
      mrp: 30,
      costPrice: 25.25,
      openingStock: index === 1 ? 0 : 12,
    }));

    const before = database.statements;
    const response = await addToShop(shop, lines);
    const statements = database.statements - before;

    expect(response.status).toBe(201);
    expect(response.body.data).toMatchObject({ added: 200, skipped: 0, failed: 0 });
    console.log(`[catalog-cart] a 200-line cart took ${statements} statements`);
    expect(statements).toBeLessThanOrEqual(30);

    const results = response.body.data.results as CartResult[];
    expect(results.map((result) => result.masterItemId)).toEqual(items.map((item) => item.id));
    expect(results.every((result) => result.status === "ADDED" && result.reason === null)).toBe(true);

    const product = await prisma.product.findUniqueOrThrow({
      where: { id: results[1]!.productId! },
      include: {
        translations: true,
        category: { include: { parent: true, translations: true } },
        brand: { include: { translations: true } },
        taxRate: true,
        primaryUnit: true,
        variants: { include: { translations: true, unit: true } },
      },
    });
    expect(product).toMatchObject({
      name: items[1]!.canonicalName,
      status: "ACTIVE",
      productType: "VARIABLE",
      hasVariants: true,
      trackInventory: true,
      allowNegativeStock: false,
      sourceType: "MASTER_TEMPLATE",
      imageUrl: "https://img.test/1.jpg",
      createdById: shop.userId,
      metadata: { importedFromMasterCatalog: true, masterCatalogItemId: items[1]!.id },
      category: { name: "Milk", parent: { name: "Dairy" } },
      brand: { name: `Bulk Brand 1 ${tag}` },
      taxRate: { code: "GST5" },
      primaryUnit: { code: "pcs" },
    });
    expect(product.createdAt).toBeInstanceOf(Date);
    expect(Math.abs(Date.now() - product.createdAt.getTime())).toBeLessThan(60_000);
    expect(product.translations.map((translation) => translation.language).sort()).toEqual(["EN", "HI"]);
    expect(product.brand!.translations).toMatchObject([{ language: "HI", name: "ब्रांड 1" }]);
    expect(product.category!.translations).toHaveLength(2);
    const [variant] = product.variants;
    expect(variant).toMatchObject({
      name: "500 g",
      barcode: items[1]!.variantTemplates[0]!.barcode,
      isDefault: true,
      isActive: true,
      attributes: { size: "500 g" },
      metadata: { masterCatalogVariantTemplateId: items[1]!.variantTemplates[0]!.id },
      unit: { code: "pcs" },
    });
    expect([variant!.sellingPrice, variant!.mrp, variant!.costPrice].map(Number)).toEqual([28.5, 30, 25.25]);

    // Categories and brands are made once and shared.
    expect(await prisma.category.count({ where: { organizationId: shop.organizationId } })).toBe(2);
    expect(await prisma.brand.count({ where: { organizationId: shop.organizationId } })).toBe(40);

    // Stock: a balance for every size, and an opening entry where there is stock.
    expect(await onHand(results[0]!.variantId!)).toEqual([12]);
    expect(await onHand(results[1]!.variantId!)).toEqual([0]);
    const ledger = await prisma.inventoryLedger.findMany({ where: { organizationId: shop.organizationId } });
    expect(ledger).toHaveLength(199);
    const entry = ledger.find((row) => row.variantId === results[0]!.variantId)!;
    expect(entry).toMatchObject({ movementType: "OPENING", referenceType: "MANUAL", branchId: shop.branchId, createdById: shop.userId });
    expect([entry.quantityDelta, entry.beforeOnHand, entry.afterOnHand, entry.unitCost].map(Number)).toEqual([12, 0, 12, 25.25]);
    const audit = await prisma.auditLog.findMany({ where: { organizationId: shop.organizationId, action: { not: "LOGIN" } } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: "CREATE", entityType: "MasterCatalogCartImport", actorUserId: shop.userId, entityId: entry.referenceId });

    // What customers get.
    const marketplace = await request(app)
      .get(`/api/internal/marketplace/organizations/${shop.organizationId}/catalog`)
      .set("X-Internal-Service-Token", env.MARKETPLACE_INTERNAL_TOKEN!)
      .query({ branchId: shop.branchId, limit: 100, search: "Bulk Item 0" });
    expect(marketplace.status).toBe(200);
    const listed = (marketplace.body.data.items as Array<Record<string, unknown>>).find(
      (item) => item.id === results[0]!.productId,
    )!;
    expect(JSON.stringify(listed)).toContain("https://img.test/");
    expect(listed).toMatchObject({ price: 29, mrp: 30, availableQty: 12, isAvailable: true });

    // The same request again changes nothing.
    await prisma.productVariant.update({ where: { id: results[0]!.variantId! }, data: { sellingPrice: 27 } });
    const again = await addToShop(shop, lines.map((line) => ({ ...line, sellingPrice: 20, openingStock: 99 })));
    expect(again.status).toBe(201);
    expect(again.body.data).toMatchObject({ added: 0, skipped: 200, failed: 0 });
    expect((again.body.data.results as CartResult[]).map((result) => [result.productId, result.variantId])).toEqual(
      results.map((result) => [result.productId, result.variantId]),
    );
    expect(await prisma.product.count({ where: { organizationId: shop.organizationId } })).toBe(200);
    expect(Number((await prisma.productVariant.findUniqueOrThrow({ where: { id: results[0]!.variantId! } })).sellingPrice)).toBe(27);
    expect(await onHand(results[0]!.variantId!)).toEqual([12]);
    expect(await prisma.inventoryLedger.count({ where: { organizationId: shop.organizationId } })).toBe(199);
  }, 60_000);

  it("adds each product once when the same cart arrives several times together", async () => {
    const shop = await createShop();
    const items = [];
    for (let index = 0; index < 5; index += 1) {
      items.push(await createItem({ name: `Twin ${index} ${tag}`, brand: `Twin Brand ${tag}`, categoryId: milkId, sizes: [{ code: "a", name: "1 pc", barcode: nextBarcode() }] }));
    }
    const lines = items.map((item) => ({ masterItemId: item.id, variantTemplateId: item.variantTemplates[0]!.id, sellingPrice: 10, openingStock: 3 }));

    const responses = await Promise.all([addToShop(shop, lines), addToShop(shop, lines.slice(2)), addToShop(shop, [...lines].reverse())]);

    expect(responses.map((response) => response.status)).toEqual([201, 201, 201]);
    expect(responses.reduce((sum, response) => sum + response.body.data.added, 0)).toBe(5);
    expect(responses.reduce((sum, response) => sum + response.body.data.skipped, 0)).toBe(8);
    expect(await prisma.product.count({ where: { organizationId: shop.organizationId } })).toBe(5);
    expect(await prisma.category.count({ where: { organizationId: shop.organizationId } })).toBe(2);
    expect(await prisma.brand.count({ where: { organizationId: shop.organizationId } })).toBe(1);
    const balances = await prisma.inventoryBalance.findMany({ where: { organizationId: shop.organizationId } });
    expect(balances.map((balance) => Number(balance.onHand))).toEqual([3, 3, 3, 3, 3]);
  });

  it("waits when another server is writing to the database", async () => {
    const shop = await createShop();
    const item = await createItem({ name: `Waiting ${tag}` });
    const otherServer = createClient({ url: env.DATABASE_URL });
    const writing = await otherServer.transaction("write");
    const release = setTimeout(() => void writing.commit(), 300);

    const response = await addToShop(shop, [{ masterItemId: item.id, sellingPrice: 10, openingStock: 1 }]);
    clearTimeout(release);
    otherServer.close();

    expect(response.status).toBe(201);
    expect(response.body.data).toMatchObject({ added: 1, failed: 0 });
    expect(await prisma.product.count({ where: { organizationId: shop.organizationId } })).toBe(1);
  });

  it("puts a new size into the product the shop already has", async () => {
    const shop = await createShop();
    const item = await createItem({
      name: `Butter ${tag}`,
      sizes: [
        { code: "100", name: "100 g", barcode: nextBarcode() },
        { code: "500", name: "500 g", barcode: nextBarcode() },
        { code: "1kg", name: "1 kg", barcode: nextBarcode() },
      ],
    });
    const line = (index: number, sellingPrice: number) => ({ masterItemId: item.id, variantTemplateId: item.variantTemplates[index]!.id, sellingPrice, openingStock: 2 });

    const first = await addToShop(shop, [line(1, 250)]);
    const second = await addToShop(shop, [line(1, 999), line(2, 480), line(0, 60)]);

    const productId = first.body.data.results[0].productId;
    expect(second.body.data).toMatchObject({ added: 2, skipped: 1 });
    expect((second.body.data.results as CartResult[]).map((result) => result.status)).toEqual(["ALREADY_IN_SHOP", "ADDED", "ADDED"]);
    expect((second.body.data.results as CartResult[]).map((result) => result.productId)).toEqual([productId, productId, productId]);
    const variants = await prisma.productVariant.findMany({ where: { productId }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }] });
    expect(variants.map((variant) => [variant.name, Number(variant.sellingPrice), variant.isDefault])).toEqual([
      ["500 g", 250, true],
      ["100 g", 60, false],
      ["1 kg", 480, false],
    ]);

    const [listed] = (await browse(shop, { q: `butter ${tag}` })).body.data.items;
    expect(listed.inShop.productId).toBe(productId);
    expect([...listed.inShop.variantTemplateIds].sort()).toEqual(item.variantTemplates.map((template) => template.id).sort());
  });

  it("turns a single product into one with sizes when a size is added to it", async () => {
    const shop = await createShop();
    const item = await createItem({ name: `Ghee ${tag}`, sizes: [{ code: "s", name: "200 ml" }, { code: "l", name: "1 l" }] });
    const product = await prisma.product.create({
      data: {
        organizationId: shop.organizationId, name: "Ghee", slug: "ghee", productType: "SIMPLE", masterCatalogItemId: item.id,
        variants: { create: { organizationId: shop.organizationId, name: "200ml", sku: "GHEE", costPrice: 0, sellingPrice: 150, isDefault: true } },
      },
    });

    const response = await addToShop(shop, item.variantTemplates.map((template) => ({ masterItemId: item.id, variantTemplateId: template.id, sellingPrice: 600 })));

    expect((response.body.data.results as CartResult[]).map((result) => [result.status, result.productId])).toEqual([
      ["ALREADY_IN_SHOP", product.id],
      ["ADDED", product.id],
    ]);
    expect(await prisma.product.findUnique({ where: { id: product.id } })).toMatchObject({ productType: "VARIABLE", hasVariants: true });
  });

  it("adds the good lines and says what is wrong with each bad one", async () => {
    const shop = await createShop();
    const item = await createItem({ name: `Mixed ${tag}`, sizes: [{ code: "a", name: "A" }, { code: "b", name: "B" }, { code: "off", name: "Off", isActive: false }] });
    const plain = await createItem({ name: `Loose ${tag}` });
    const gone = await createItem({ name: `Gone ${tag}`, isActive: false });
    const [sizeA, sizeB, sizeOff] = item.variantTemplates;

    const response = await addToShop(shop, [
      { masterItemId: item.id, variantTemplateId: sizeA!.id, sellingPrice: 31, mrp: 30 },
      { masterItemId: item.id, variantTemplateId: sizeA!.id, sellingPrice: 0 },
      { masterItemId: item.id, variantTemplateId: sizeA!.id },
      { masterItemId: item.id, variantTemplateId: sizeA!.id, sellingPrice: "abc" },
      { masterItemId: item.id, variantTemplateId: sizeA!.id, sellingPrice: 20, openingStock: -1 },
      { masterItemId: item.id, variantTemplateId: sizeA!.id, sellingPrice: 20, openingStock: 8901030895566 },
      { masterItemId: item.id, variantTemplateId: null, sellingPrice: 20 },
      { masterItemId: item.id, variantTemplateId: "nope", sellingPrice: 20 },
      { masterItemId: item.id, variantTemplateId: sizeOff!.id, sellingPrice: 20 },
      { masterItemId: "nope", variantTemplateId: null, sellingPrice: 20 },
      { masterItemId: gone.id, variantTemplateId: null, sellingPrice: 20 },
      { masterItemId: item.id, variantTemplateId: sizeB!.id, sellingPrice: "30", mrp: 30, costPrice: null },
      { masterItemId: item.id, variantTemplateId: sizeB!.id, sellingPrice: 25 },
      { masterItemId: plain.id, sellingPrice: 15 },
    ]);

    expect(response.status).toBe(201);
    expect(response.body.data).toMatchObject({ added: 2, skipped: 1, failed: 11 });
    const results = response.body.data.results as CartResult[];
    expect(results.map((result) => result.reason)).toEqual([
      "The selling price can't be more than the MRP (₹30)",
      "The selling price must be at least ₹1",
      "Enter the selling price",
      "Enter the selling price as a number",
      "The stock can't be less than 0",
      "The stock is too large",
      "Choose a size",
      "This size is no longer in the catalog",
      "This size is no longer in the catalog",
      "This product is no longer in the catalog",
      "This product is no longer in the catalog",
      null,
      "This is in your cart twice",
      null,
    ]);
    expect(results[0]).toMatchObject({ status: "FAILED", productId: null, variantId: null });
    expect(results[12]).toMatchObject({ status: "ALREADY_IN_SHOP", productId: results[11]!.productId, variantId: results[11]!.variantId });

    const products = await prisma.product.findMany({ where: { organizationId: shop.organizationId }, include: { variants: true } });
    expect(products).toHaveLength(2);
    expect(products.find((product) => product.masterCatalogItemId === item.id)!.variants.map((variant) => [variant.name, variant.isDefault])).toEqual([["B", true]]);
    expect(products.find((product) => product.masterCatalogItemId === plain.id)).toMatchObject({ productType: "SIMPLE", hasVariants: false });

    // A line that failed can be corrected and sent again with the rest.
    const retry = await addToShop(shop, [
      { masterItemId: item.id, variantTemplateId: sizeA!.id, sellingPrice: 29, mrp: 30 },
      { masterItemId: plain.id, variantTemplateId: null, sellingPrice: 15 },
    ]);
    expect((retry.body.data.results as CartResult[]).map((result) => result.status)).toEqual(["ADDED", "ALREADY_IN_SHOP"]);
  });

  it("refuses only a malformed request as a whole", async () => {
    const shop = await createShop();
    const good = { masterItemId: "x", variantTemplateId: null, sellingPrice: 10 };
    for (const body of [
      {},
      { branchId: shop.branchId },
      { branchId: shop.branchId, lines: [] },
      { branchId: shop.branchId, lines: Array.from({ length: 201 }, () => good) },
      { branchId: shop.branchId, lines: [{ ...good, sellingPrice: { amount: 10 } }] },
      { branchId: shop.branchId, lines: [{ sellingPrice: 10 }] },
      { lines: [good] },
    ]) {
      const response = await request(app).post("/api/master-catalog/cart/import").set(shop.headers).send(body);
      expect(response.status, JSON.stringify(body).slice(0, 80)).toBe(400);
    }
  });

  it("keeps the shop's own photos, and adds more to a product it already has", async () => {
    const shop = await createShop();
    const item = await createItem({ name: `Photo Rice ${tag}`, sizes: [{ code: "1", name: "1 kg" }, { code: "5", name: "5 kg" }] });
    const [small, big] = item.variantTemplates;
    const url = (name: string) => `https://res.cloudinary.com/demo/${name}.jpg`;
    const line = (template: typeof small, photos: object) => ({ masterItemId: item.id, variantTemplateId: template!.id, sellingPrice: 50, ...photos });

    const first = await addToShop(shop, [line(small, { imageUrl: url("front"), morePhotos: [url("back"), url("label")] })]);
    expect(first.body.data.results[0].status, JSON.stringify(first.body)).toBe("ADDED");
    const { productId, variantId } = first.body.data.results[0];
    const read = () => prisma.product.findUniqueOrThrow({ where: { id: productId }, include: { variants: true } });
    let product = await read();
    expect(product.imageUrl).toBe(url("front"));
    expect(product.morePhotos).toEqual([url("back"), url("label")]);
    expect(product.variants.find((variant) => variant.id === variantId)!.imageUrl).toBe(url("front"));

    const second = await addToShop(shop, [line(big, { imageUrl: url("big"), morePhotos: [url("label"), url("inside")] })]);
    expect(second.body.data.results[0].status).toBe("ADDED");
    product = await read();
    expect(product.imageUrl).toBe(url("front"));
    expect(product.morePhotos).toEqual([url("back"), url("label"), url("inside")]);
    expect(product.variants.find((variant) => variant.id !== variantId)!.imageUrl).toBe(url("big"));

    const tooMany = await addToShop(shop, [line(big, { morePhotos: ["1", "2", "3", "4", "5", "6"].map(url) })]);
    expect(tooMany.status).toBe(400);
  });

  it("gives a new product all photos of the catalog, unless the shop chose its own", async () => {
    const url = (name: string) => `https://res.cloudinary.com/demo/${name}.jpg`;
    const item = await createItem({ name: `Many Photos ${tag}`, sizes: [{ code: "1", name: "1 kg" }] });
    await prisma.masterCatalogItem.update({ where: { id: item.id }, data: { defaultImageUrl: url("front"), morePhotos: [url("back"), url("label")] } });
    const add = async (photos: object) => {
      const response = await addToShop(await createShop(), [{ masterItemId: item.id, variantTemplateId: item.variantTemplates[0]!.id, sellingPrice: 50, ...photos }]);
      expect(response.body.data.results[0].status, JSON.stringify(response.body)).toBe("ADDED");
      return prisma.product.findUniqueOrThrow({ where: { id: response.body.data.results[0].productId } });
    };

    const plain = await add({});
    expect([plain.imageUrl, plain.morePhotos]).toEqual([url("front"), [url("back"), url("label")]]);
    expect((await add({ morePhotos: [url("mine")] })).morePhotos).toEqual([url("mine")]);
    expect((await add({ morePhotos: [] })).morePhotos ?? []).toEqual([]);

    // A new main photo also replaces the old one on the sizes that showed it.
    const sizeId = item.variantTemplates[0]!.id;
    await prisma.masterCatalogVariantTemplate.update({ where: { id: sizeId }, data: { metadata: { photo: { url: url("front") }, kept: true } } });
    const changed = await request(app)
      .patch(`/api/master-catalog/items/${item.id}`)
      .set("Authorization", `Bearer ${await getSuperAdminToken()}`)
      .send({ defaultImageUrl: url("new"), morePhotos: [url("front")] });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body.data).toMatchObject({ defaultImageUrl: url("new"), morePhotos: [url("front")] });
    expect((await prisma.masterCatalogVariantTemplate.findUniqueOrThrow({ where: { id: sizeId } })).metadata).toEqual({ kept: true });
    expect(await prisma.masterCatalogItem.findUniqueOrThrow({ where: { id: item.id } })).toMatchObject({ defaultImageUrl: url("new"), morePhotos: [url("front")] });
  });

  it("doesn't add goods the shop already sells under the same barcode", async () => {
    const shop = await createShop();
    const barcode = nextBarcode();
    const item = await createItem({ name: `Noodles ${tag}`, sizes: [{ code: "70", name: "70 g", barcode }] });
    const lookalike = await createItem({ name: `Noodles Copy ${tag}`, sizes: [{ code: "70", name: "70 g", barcode }] });
    const line = (from: typeof item) => ({ masterItemId: from.id, variantTemplateId: from.variantTemplates[0]!.id, sellingPrice: 14 });
    const own = await prisma.product.create({
      data: {
        organizationId: shop.organizationId, name: "My noodles", slug: "my-noodles", productType: "SIMPLE",
        variants: { create: { organizationId: shop.organizationId, name: "My noodles", sku: "MINE", barcode, costPrice: 0, sellingPrice: 13, isDefault: true } },
      },
      include: { variants: true },
    });

    const taken = await addToShop(shop, [line(item)]);
    expect(taken.body.data.results[0]).toMatchObject({
      status: "ALREADY_IN_SHOP", productId: own.id, variantId: own.variants[0]!.id, reason: 'You already sell this as "My noodles"',
    });
    // Sorted by name, and the random tag decides which of the two names comes first.
    const listed = (await browse(shop, { q: `noodles ${tag}` })).body.data.items as Array<{ id: string; inShop: unknown }>;
    expect(listed).toHaveLength(2);
    expect(Object.fromEntries(listed.map((entry) => [entry.id, entry.inShop]))).toEqual({
      [item.id]: { productId: own.id, variantTemplateIds: [item.variantTemplates[0]!.id] },
      [lookalike.id]: { productId: own.id, variantTemplateIds: [lookalike.variantTemplates[0]!.id] },
    });

    // Once that product is deleted, its barcode is free for the new one.
    expect((await request(app).delete(`/api/products/${own.id}`).set(shop.headers)).status).toBe(200);
    const added = await addToShop(shop, [line(item), line(lookalike)]);
    expect((added.body.data.results as CartResult[]).map((result) => result.status)).toEqual(["ADDED", "ALREADY_IN_SHOP"]);
    expect(added.body.data.results[1].reason).toBe(`It has the same barcode as "${item.canonicalName}"`);
    const holders = await prisma.productVariant.findMany({ where: { organizationId: shop.organizationId, barcode } });
    expect(holders.map((variant) => variant.id)).toEqual([added.body.data.results[0].variantId]);

    // Deleting it and adding it again works too: a new product, not a clash.
    expect((await request(app).delete(`/api/products/${added.body.data.results[0].productId}`).set(shop.headers)).status).toBe(200);
    const readded = await addToShop(shop, [line(item)]);
    expect(readded.body.data.results[0]).toMatchObject({ status: "ADDED", reason: null });
  });

  it("uses the category the shop typed in itself instead of making a second one with the same name", async () => {
    for (const older of [false, true]) {
      const shop = await createShop();
      const own = await prisma.category.create({ data: { organizationId: shop.organizationId, name: " milk", slug: "my-milk-shelf", description: "Ours" } });
      const item = await createItem({ name: `Own Category ${older} ${tag}`, categoryId: milkId });
      const added = older
        ? await request(app).post(`/api/master-catalog/items/${item.id}/import`).set(shop.headers)
            .send({ categoryMode: "AUTO_CREATE", strictIndustryMatch: false, pricingOverrides: { variantPrices: [{ sellingPrice: 12 }] } })
        : await addToShop(shop, [{ masterItemId: item.id, sellingPrice: 12 }]);
      expect(added.status).toBeLessThan(300);
      // Its main category "Dairy" isn't needed either.
      expect(await prisma.category.findMany({ where: { organizationId: shop.organizationId } })).toEqual([own]);
      expect(await prisma.product.findFirst({ where: { organizationId: shop.organizationId } })).toMatchObject({ categoryId: own.id });
    }
  });

  it("keeps the shop's own category name and brings back a deleted one", async () => {
    const shop = await createShop();
    const one = await createItem({ name: `Cat One ${tag}`, categoryId: milkId, brand: `Own Brand ${tag}` });
    const two = await createItem({ name: `Cat Two ${tag}`, categoryId: milkId, brand: `Own Brand ${tag}` });
    const three = await createItem({ name: `Cat Three ${tag}`, categoryId: milkId, brand: `Own Brand ${tag}` });
    const add = (item: { id: string }) => addToShop(shop, [{ masterItemId: item.id, sellingPrice: 10 }]);
    await add(one);
    const milk = await prisma.category.findFirstOrThrow({ where: { organizationId: shop.organizationId, name: "Milk" } });

    await prisma.category.update({ where: { id: milk.id }, data: { name: "Fresh milk", slug: "fresh-milk" } });
    const second = await add(two);
    expect(await prisma.product.findUnique({ where: { id: second.body.data.results[0].productId } })).toMatchObject({ categoryId: milk.id });
    expect(await prisma.category.findUnique({ where: { id: milk.id } })).toMatchObject({ name: "Fresh milk" });

    await prisma.category.update({ where: { id: milk.id }, data: { slug: milk.slug, deletedAt: new Date(), isActive: false } });
    await prisma.brand.updateMany({ where: { organizationId: shop.organizationId }, data: { deletedAt: new Date(), isActive: false } });
    await add(three);
    expect(await prisma.category.findUnique({ where: { id: milk.id } })).toMatchObject({ deletedAt: null, isActive: true });
    const brands = await prisma.brand.findMany({ where: { organizationId: shop.organizationId } });
    expect(brands).toMatchObject([{ deletedAt: null, isActive: true }]);
  });

  it("only lets managers add, and only to branches they work in", async () => {
    const shop = await createShop();
    const otherBranch = await prisma.branch.create({ data: { organizationId: shop.organizationId, code: `D${uniqueSuffix()}`, name: "Other", type: "STORE" } });
    const item = await createItem({ name: `Guarded ${tag}` });
    const lines = [{ masterItemId: item.id, sellingPrice: 10 }];
    const access = { scope: "SELECTED", branchIds: [otherBranch.id] };
    const staff = await addMember(shop.organizationId, "STAFF");
    const limited = await addMember(shop.organizationId, "MANAGER", access);
    // The same limit, come back from the database as text.
    const limitedAsText = await addMember(shop.organizationId, "MANAGER", JSON.stringify(access));
    const stranger = await createShop();

    expect((await addToShop({ branchId: shop.branchId, headers: staff.headers }, lines)).status).toBe(403);
    expect((await addToShop({ branchId: shop.branchId, headers: limited.headers }, lines)).status).toBe(403);
    expect((await addToShop({ branchId: shop.branchId, headers: limitedAsText.headers }, lines)).status).toBe(403);
    expect((await addToShop({ branchId: shop.branchId, headers: { ...stranger.headers, "x-organization-id": shop.organizationId } }, lines)).status).toBe(403);
    expect((await addToShop({ branchId: shop.branchId, headers: stranger.headers }, lines)).status).toBe(404);
    expect((await addToShop({ branchId: shop.branchId, headers: {} }, lines)).status).toBe(401);
    expect(await prisma.product.count({ where: { organizationId: { in: [shop.organizationId, stranger.organizationId] } } })).toBe(0);

    expect((await browse(staff, { q: `guarded ${tag}` })).body.data.items).toHaveLength(1);
    expect((await addToShop({ branchId: otherBranch.id, headers: limited.headers }, lines)).body.data.added).toBe(1);
  });
});

describe("browsing the catalog as a shop", () => {
  it("never shows what other shops have", async () => {
    const shop = await createShop();
    const other = await createShop();
    const barcode = nextBarcode();
    const item = await createItem({ name: `Private ${tag}`, sizes: [{ code: "a", name: "A", barcode }] });
    const added = await addToShop(other, [{ masterItemId: item.id, variantTemplateId: item.variantTemplates[0]!.id, sellingPrice: 10 }]);
    const { productId, variantId } = added.body.data.results[0];

    const responses = await Promise.all([
      browse(shop, { q: `private ${tag}` }),
      request(app).get(`/api/master-catalog/items/${item.id}`).set(shop.headers),
      request(app).get(`/api/master-catalog/industries/${industryId}/featured-items`).set(shop.headers).query({ limit: 50 }),
      request(app).get(`/api/master-catalog/barcode/${barcode}`).set(shop.headers),
    ]);

    for (const response of responses) {
      expect(response.status).toBe(200);
      for (const secret of [other.organizationId, productId, variantId, "importedProducts"]) {
        expect(response.text).not.toContain(secret);
      }
    }
    expect(responses[0]!.body.data.items[0]).toMatchObject({ inShop: null, alreadyImportedProductId: null, importable: false });
    expect(responses[3]!.body.data).toMatchObject({ item: { id: item.id, inShop: null }, shopVariant: null });
  });

  it("finds items by every word, brand, barcode, size and category", async () => {
    const shop = await createShop();
    const barcode = nextBarcode();
    const taaza = await createItem({
      name: `Taaza Toned Milk ${tag}`,
      brand: `Haldiram's ${tag}`,
      brandNames: { HI: "हल्दीराम" },
      categoryId: milkId,
      sizes: [{ code: "500", name: "500 ml", barcode, photo: "https://img.test/500.jpg" }, { code: "1", name: "1 l" }, { code: "off", name: "9 l", isActive: false }],
    });
    const curd = await createItem({ name: `Curd ${tag}`, brand: `Mother ${tag}`, categoryId: dairyId });
    const names = async (query: Record<string, unknown>) =>
      (await browse(shop, query)).body.data.items.map((item: { id: string }) => item.id);

    expect(await names({ q: `milk taaza ${tag}` })).toEqual([taaza.id]);
    expect(await names({ q: `HALDIRAMS milk ${tag}` })).toEqual([taaza.id]);
    expect(await names({ q: `haldiram's, ${tag}` })).toEqual([taaza.id]);
    expect(await names({ q: `milk mother ${tag}` })).toEqual([]);
    expect(await names({ q: barcode })).toEqual([taaza.id]);
    expect(await names({ q: `taaza 500ml ${tag}` })).toEqual([taaza.id]);
    expect(await names({ q: `taaza 1 ltr ${tag}` })).toEqual([taaza.id]);
    expect(await names({ q: `taaza 750ml ${tag}` })).toEqual([]);
    expect(await names({ q: `curd 505050% ${tag}` })).toEqual([]);
    expect(await names({ brand: `Mother ${tag}` })).toEqual([curd.id]);
    expect(await names({ q: tag, categoryId: milkId, brand: `Haldiram's ${tag}` })).toEqual([taaza.id]);
    expect(await names({ categoryId: dairyId, q: `t ${tag} a`, brand: `Haldiram's ${tag}` })).toEqual([taaza.id]);

    const [listed] = (await browse(shop, { q: `taaza ${tag}` })).body.data.items;
    expect(listed.variantTemplates.map((size: { name: string; imageUrl: string | null }) => [size.name, size.imageUrl])).toEqual([
      ["500 ml", "https://img.test/500.jpg"],
      ["1 l", null],
    ]);
    expect(listed.category.displayName).toBe("Milk");

    const brands = async (query: Record<string, unknown>) =>
      (await request(app).get("/api/master-catalog/brands").set(shop.headers).query({ industryId, ...query })).body.data.items;
    expect(await brands({ q: `haldirams ${tag}` })).toEqual([
      { name: `Haldiram's ${tag}`, displayName: `Haldiram's ${tag}`, logoUrl: "https://img.test/logo.png", itemCount: 1 },
    ]);
    expect(await brands({ q: "हल्दीराम", lang: "hi" })).toMatchObject([{ displayName: "हल्दीराम" }]);
    expect(await brands({ q: `mother ${tag}`, categoryId: milkId })).toEqual([]);
    expect(await brands({ q: `haldiram ${tag}`, categoryId: dairyId })).toHaveLength(1);
    expect((await request(app).get("/api/master-catalog/brands").set(shop.headers)).status).toBe(400);
  });

  it("counts items per category, including its subcategories", async () => {
    const shop = await createShop();
    const industry = (await createIndustry("cart_tree")).id;
    const main = await createCategory(industry, "Main");
    const sub = await createCategory(industry, "Sub", main.id);
    const hidden = await createCategory(industry, "Hidden", null, false);
    await createCategory(industry, "Under hidden", hidden.id);
    await createItem({ name: "Tree 1", categoryId: main.id }, industry);
    await createItem({ name: "Tree 2", categoryId: sub.id }, industry);
    await createItem({ name: "Tree 3", categoryId: sub.id }, industry);
    await createItem({ name: "Tree 4", categoryId: sub.id, isActive: false }, industry);
    const tree = async (query: Record<string, unknown>) =>
      (await request(app).get("/api/master-catalog/categories/tree").set(shop.headers).query({ industryId: industry, ...query })).body.data;

    expect(await tree({ activeOnly: true })).toMatchObject([{ id: main.id, displayName: "Main", itemCount: 3, children: [{ id: sub.id, itemCount: 2, children: [] }] }]);
    expect(await tree({ activeOnly: true })).toHaveLength(1);
    expect(await tree({})).toHaveLength(2);
  });

  it("looks up a scanned barcode in the catalog and in the shop", async () => {
    const shop = await createShop();
    const barcode = `0${nextBarcode().slice(0, 12)}`;
    const item = await createItem({ name: `Scanned ${tag}`, sizes: [{ code: "x", name: "X" }, { code: "a", name: "250 g", barcode }] });
    const scan = async (code: string) => {
      const response = await request(app).get(`/api/master-catalog/barcode/${encodeURIComponent(code)}`).set(shop.headers);
      expect(response.status).toBe(200);
      return response.body.data;
    };

    expect(await scan("0000000000000")).toEqual({ item: null, variantTemplateId: null, shopVariant: null });
    expect(await scan(barcode)).toMatchObject({ item: { id: item.id, inShop: null }, variantTemplateId: item.variantTemplates[1]!.id, shopVariant: null });
    // The same code as a scanner without the leading zero reads it.
    expect(await scan(barcode.slice(1))).toMatchObject({ item: { id: item.id } });

    const added = await addToShop(shop, [{ masterItemId: item.id, variantTemplateId: item.variantTemplates[1]!.id, sellingPrice: 10 }]);
    const { productId, variantId } = added.body.data.results[0];
    expect((await scan(barcode)).shopVariant).toEqual({ productId, variantId, name: `Scanned ${tag} (250 g)` });

    const ownBarcode = nextBarcode();
    const own = await prisma.product.create({
      data: {
        organizationId: shop.organizationId, name: "Home pickle", slug: "home-pickle", productType: "SIMPLE",
        variants: { create: { organizationId: shop.organizationId, name: "Home pickle", sku: "PICKLE", barcode: ownBarcode, costPrice: 0, sellingPrice: 80, isDefault: true } },
      },
      include: { variants: true },
    });
    expect(await scan(ownBarcode)).toEqual({ item: null, variantTemplateId: null, shopVariant: { productId: own.id, variantId: own.variants[0]!.id, name: "Home pickle" } });
  });
});

describe("the older import", () => {
  const importOne = (shop: Shop, itemId: string, body: object) =>
    request(app).post(`/api/master-catalog/items/${itemId}/import`).set(shop.headers).send({ categoryMode: "AUTO_CREATE", strictIndustryMatch: false, ...body });

  it("never saves a product or size at 0 rupees", async () => {
    const shop = await createShop();
    const plain = await createItem({ name: `Unpriced ${tag}` });
    const sized = await createItem({ name: `Half priced ${tag}`, sizes: [{ code: "a", name: "A", mrp: 50 }, { code: "b", name: "B", mrp: 90 }, { code: "c", name: "C" }] });
    const [sizeA, sizeB] = sized.variantTemplates;

    const refused = await importOne(shop, plain.id, {});
    expect(refused.status).toBe(400);
    expect(refused.body.message).toBe(`Enter the selling price for ${plain.canonicalName}`);
    expect((await importOne(shop, plain.id, { pricingOverrides: { variantPrices: [{ sellingPrice: 12 }] } })).status).toBe(201);

    // As the web dialog sends it: size B's price was cleared because the shop doesn't sell it.
    const imported = await importOne(shop, sized.id, {
      pricingOverrides: { variantPrices: [{ masterVariantTemplateId: sizeA!.id, sellingPrice: "45" }, { masterVariantTemplateId: sizeB!.id, mrp: "90" }] },
    });
    expect(imported.status).toBe(201);
    expect(imported.body.data).toMatchObject({ alreadyExisted: false, product: { name: sized.canonicalName } });
    expect(imported.body.data.product.variants.map((variant: { name: string; sellingPrice: string }) => [variant.name, Number(variant.sellingPrice)])).toEqual([["A", 45]]);
  });

  it("says what a bulk import saved when one item fails", async () => {
    const shop = await createShop();
    const good = await createItem({ name: `Many good ${tag}`, sizes: [{ code: "a", name: "A", mrp: 50 }] });
    const bad = await createItem({ name: `Many bad ${tag}` });
    const last = await createItem({ name: `Many last ${tag}`, sizes: [{ code: "a", name: "A", mrp: 20 }] });
    const importMany = (ids: string[]) =>
      request(app).post("/api/master-catalog/items/import-many").set(shop.headers)
        .send({ categoryMode: "AUTO_CREATE", strictIndustryMatch: false, items: ids.map((masterItemId) => ({ masterItemId })) });

    const partial = await importMany([good.id, bad.id, last.id]);
    expect(partial.status).toBe(201);
    expect(partial.body.data.items.map((item: { masterItemId: string }) => item.masterItemId)).toEqual([good.id, last.id]);
    expect(partial.body.data.failed).toEqual([{ masterItemId: bad.id, reason: `Enter the selling price for ${bad.canonicalName}` }]);

    const allGood = await importMany([good.id]);
    expect(Object.keys(allGood.body.data)).toEqual(["items"]);
    expect((await importMany([bad.id])).status).toBe(400);
  });
});

describe("signing up a shop with a big catalog", () => {
  it("copies only the main categories, quickly, for an industry with 60 categories and 150 brands", async () => {
    const industry = (await createIndustry("cart_big")).id;
    const main = [];
    for (let index = 0; index < 60; index += 1) {
      main.push(await createCategory(industry, `Aisle ${index}`));
    }
    await createCategory(industry, "Aisle 0 shelf", main[0]!.id);
    // Used to fail every sign-up: an active category under a switched-off one.
    await createCategory(industry, "Orphan", (await createCategory(industry, "Closed", null, false)).id);
    await prisma.masterCatalogItem.createMany({
      data: Array.from({ length: 150 }, (_, index) => ({
        industryId: industry, masterCategoryId: main[index % 60]!.id, code: `big-${tag}-${index}`, slug: `big-${tag}-${index}`, canonicalName: `Big ${index}`,
        productType: "SIMPLE" as const, defaultTrackMethod: "PIECE" as const, defaultBrandName: `Big Brand ${index}`, searchText: `big ${index}`,
      })),
    });

    const before = database.statements;
    const response = await request(app).post("/api/auth/register-organization-owner").send({
      fullName: "Big Owner", email: `big-${uniqueSuffix()}@nearcart-inventory.test`, password: PASSWORD, name: `Big Shop ${uniqueSuffix()}`,
      primaryIndustryId: industry, firstBranch: { name: "Main", type: "STORE", city: "Ahmedabad" },
    });
    const statements = database.statements - before;

    expect(response.status).toBe(201);
    expect(statements).toBeLessThanOrEqual(60);
    const { organizationId } = response.body.data;
    const categories = await prisma.category.findMany({ where: { organizationId }, include: { translations: true } });
    expect(categories).toHaveLength(60);
    expect(categories.every((category) => category.parentId === null && category.translations.length === 2)).toBe(true);
    expect(await prisma.brand.count({ where: { organizationId } })).toBe(0);
    expect((await prisma.taxRate.findMany({ where: { organizationId } })).map((taxRate) => taxRate.code).sort()).toEqual(["GST0", "GST12", "GST18", "GST5"]);

    // Adding the same kind of shop again leaves the shop's own changes alone.
    await prisma.category.update({ where: { id: categories[0]!.id }, data: { name: "Renamed by the shop" } });
    await prisma.taxRate.updateMany({ where: { organizationId, code: "GST5" }, data: { isInclusive: true } });
    const again = await request(app).post(`/api/organizations/${organizationId}/industries`)
      .set("Authorization", `Bearer ${await getSuperAdminToken()}`).send({ industryId: industry });
    expect(again.status).toBeLessThan(300);
    expect(await prisma.category.count({ where: { organizationId } })).toBe(60);
    expect(await prisma.category.findUnique({ where: { id: categories[0]!.id } })).toMatchObject({ name: "Renamed by the shop" });
    expect(await prisma.taxRate.findFirst({ where: { organizationId, code: "GST5" } })).toMatchObject({ isInclusive: true });
  });

  it("puts products from a subcategory under the main category copied at sign-up", async () => {
    const industry = (await createIndustry("cart_tree")).id;
    const drinks = await createCategory(industry, "Tree Drinks");
    const juice = await createCategory(industry, "Tree Juice", drinks.id);
    const mango = await createCategory(industry, "Tree Mango Juice", juice.id);
    const snacks = await createCategory(industry, "Tree Snacks");
    const chips = await createCategory(industry, "Tree Chips", snacks.id);
    const items = {
      drinks: await createItem({ name: "Tree Soda", categoryId: drinks.id }, industry),
      juice: await createItem({ name: "Tree Orange", categoryId: juice.id }, industry),
      juiceToo: await createItem({ name: "Tree Apple", categoryId: juice.id }, industry),
      mango: await createItem({ name: "Tree Mango", categoryId: mango.id }, industry),
      chips: await createItem({ name: "Tree Crisps", categoryId: chips.id }, industry),
    };

    const response = await request(app).post("/api/auth/register-organization-owner").send({
      fullName: "Tree Owner", email: `tree-${uniqueSuffix()}@nearcart-inventory.test`, password: PASSWORD, name: `Tree Shop ${uniqueSuffix()}`,
      primaryIndustryId: industry, firstBranch: { name: "Main", type: "STORE", city: "Ahmedabad" },
    });
    expect(response.status).toBe(201);
    const { organizationId } = response.body.data;
    const branch = await prisma.branch.findFirstOrThrow({ where: { organizationId } });
    const shop = { branchId: branch.id, ...(await addMember(organizationId, "MANAGER")) };
    const copied = await prisma.category.findMany({ where: { organizationId } });
    expect(copied.map((category) => category.name).sort()).toEqual(["Tree Drinks", "Tree Snacks"]);

    const added = await addToShop(shop, [items.drinks, items.juice, items.juiceToo, items.mango].map((item) => (
      { masterItemId: item.id, sellingPrice: 20, openingStock: 5 })));
    expect(added.body.data).toMatchObject({ added: 4, failed: 0 });
    // The older import meets the same categories.
    const older = await request(app).post(`/api/master-catalog/items/${items.chips.id}/import`)
      .set(shop.headers).send({ categoryMode: "AUTO_CREATE", pricingOverrides: { variantPrices: [{ sellingPrice: 10 }] } });
    expect(older.status).toBe(201);

    const categories = await prisma.category.findMany({ where: { organizationId }, include: { parent: true, translations: true } });
    expect(categories.map((category) => [category.name, category.parent?.name ?? null]).sort()).toEqual([
      ["Tree Chips", "Tree Snacks"],
      ["Tree Drinks", null],
      ["Tree Juice", "Tree Drinks"],
      ["Tree Mango Juice", "Tree Juice"],
      ["Tree Snacks", null],
    ]);
    // The copied main categories are the ones used, not replaced.
    for (const category of copied) {
      expect(categories.some((entry) => entry.id === category.id)).toBe(true);
    }
    expect(categories.every((category) => category.translations.length === 2)).toBe(true);
    const products = await prisma.product.findMany({ where: { organizationId }, include: { category: true } });
    expect(products.map((product) => [product.name, product.category?.name]).sort()).toEqual([
      ["Tree Apple", "Tree Juice"],
      ["Tree Crisps", "Tree Chips"],
      ["Tree Mango", "Tree Mango Juice"],
      ["Tree Orange", "Tree Juice"],
      ["Tree Soda", "Tree Drinks"],
    ]);

    // Both levels deleted by the shop: the next product under them brings both back.
    const idOf = (name: string) => categories.find((category) => category.name === name)!.id;
    const deleted = [idOf("Tree Drinks"), idOf("Tree Juice")];
    await prisma.category.updateMany({ where: { id: { in: deleted } }, data: { deletedAt: new Date(), isActive: false } });
    const grape = await createItem({ name: "Tree Grape", categoryId: juice.id }, industry);
    expect((await addToShop(shop, [{ masterItemId: grape.id, sellingPrice: 20, openingStock: 1 }])).body.data).toMatchObject({ added: 1 });
    expect(await prisma.category.count({ where: { id: { in: deleted }, deletedAt: null, isActive: true } })).toBe(2);
    expect(await prisma.category.count({ where: { organizationId } })).toBe(5);
  });
});
