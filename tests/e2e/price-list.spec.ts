/** The shop's own Excel or CSV list: shown first, saved only for the lines the shop ticks. */
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { addMember, areaMaker, asShop, createShop, type Shop } from "../helpers/goods-payment";

const area = areaMaker({ lat: 21.1702, lng: 72.8311 }); // Surat, this file only
const read = (shop: Shop, csv: string, extra: Record<string, string> = {}, token = shop.token) => {
  const call = request(app).post("/api/products/price-list/read").set("Authorization", `Bearer ${token}`).set("x-organization-id", shop.organizationId).field("branchId", extra.branchId ?? shop.branchId);
  if (extra.columns) call.field("columns", extra.columns);
  return call.attach("file", Buffer.from(csv), "list.csv");
};
const apply = (shop: Shop, lines: object[], branchId = shop.branchId) => asShop(shop).call("post", "/products/price-list/apply", { branchId, lines });
const item = async (shop: Shop, id: string) => {
  const { sellingPrice, mrp, costPrice, balances } = await prisma.productVariant.findUniqueOrThrow({ where: { id }, include: { balances: { where: { branchId: shop.branchId } } } });
  return { price: Number(sellingPrice), mrp: mrp && Number(mrp), cost: Number(costPrice), stock: Number(balances[0]?.onHand ?? 0) };
};
const toLines = (lines: Array<Record<string, unknown>>) =>
  lines.map(({ line, name, size, barcode, price, mrp, cost, stock, match }) => ({ line, name, size, barcode, price, mrp, cost, stock, variantId: (match as { variantId: string } | null)?.variantId }));

describe("price list from a file", () => {
  let shop: Shop;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    shop = await createShop(area());
    const add = async (name: string, size: string, sku: string, barcode?: string, extra: object = {}) => {
      const made = await asShop(shop).call("post", "/products", {
        name, productType: "SIMPLE", skipAutoTranslate: true, defaultVariant: { name: size, sku, barcode, costPrice: 20, sellingPrice: 30, mrp: 60 }, ...extra,
      });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      ids[sku] = made.body.data.variants[0].id;
    };
    await add("Amul Butter", "500 g", "BUTTER", "8901262010016");
    await add("Tata Salt", "1 kg", "SALT");
    await add("Loose Sugar", "1 kg", "SUGAR", undefined, { trackInventory: false });
  });

  it("finds products by barcode, code and name, and saves nothing yet", async () => {
    const response = await read(shop, ["Item,Barcode,SKU,Rate,MRP,Stock", "Some other name,8901262010016,,45,50,12", "TATA SALT 1KG,,,28,,-3", "whatever,,sugar,41,,7", "Total,,,114,,19"].join("\n"));
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const { lines, needsColumns } = response.body.data;
    expect(needsColumns).toBe(false);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatchObject({ line: 2, price: 45, mrp: 50, stock: 12, problem: null, match: { variantId: ids.BUTTER, name: "Amul Butter", size: "500 g", price: 30, stock: 0 } });
    expect(lines[1]).toMatchObject({ price: 28, stock: null, problem: null, match: { variantId: ids.SALT } });
    expect(lines[1].note).toContain("below 0");
    expect(lines[2]).toMatchObject({ price: 41, stock: null, match: { variantId: ids.SUGAR } });
    expect(await item(shop, ids.BUTTER!)).toMatchObject({ price: 30, stock: 0 });
  });

  it("names what can't be right", async () => {
    const { lines } = (await read(shop, ["Item,Rate,MRP", "Tata Salt 1 kg,70,", "Amul Butter 500g,45,50", "amul butter 500 gm,46,50", "New Thing,,20"].join("\n"))).body.data;
    expect(lines.map((line: { problem: string | null }) => line.problem)).toEqual([
      "The price ₹70 is above the MRP ₹60.", null, "The same product as line 3.", "No price for this new product.",
    ]);
  });

  it("saves the ticked lines, new products too, and a second time changes nothing", async () => {
    const barcode = `89${String(Date.now()).slice(-11)}`;
    const { lines } = (await read(shop, ["Item,Pack,Barcode,Rate,MRP,Cost,Qty", "Amul Butter,500 g,,45.5,50,40,12", `Homemade Pickle,250 g,${barcode},90,,,4`, "Tata Salt,1 kg,,28,,,9"].join("\n"))).body.data;
    const first = await apply(shop, toLines(lines));
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.data).toEqual({ added: 1, changed: 2, same: 0, failed: [] });
    expect(await item(shop, ids.BUTTER!)).toEqual({ price: 45.5, mrp: 50, cost: 40, stock: 12 });
    expect(await item(shop, ids.SALT!)).toEqual({ price: 28, mrp: 60, cost: 20, stock: 9 });
    const pickle = await prisma.productVariant.findFirstOrThrow({ where: { organizationId: shop.organizationId, barcode }, include: { product: true } });
    expect(pickle).toMatchObject({ name: "250 g", product: { name: "Homemade Pickle", status: "ACTIVE" } });
    expect(await item(shop, pickle.id)).toMatchObject({ price: 90, stock: 4 });

    expect((await apply(shop, toLines(lines))).body.data).toEqual({ added: 0, changed: 0, same: 3, failed: [] });
  });

  it("one bad line does not stop the others", async () => {
    const result = (await apply(shop, [{ line: 2, variantId: ids.SALT, price: 61 }, { line: 3, variantId: "gone", price: 5 }, { line: 4, variantId: ids.BUTTER, price: 44, stock: 3 }, { line: 5, name: "Free thing", price: 0 }])).body.data;
    expect(result).toMatchObject({ added: 0, changed: 1 });
    expect(result.failed.map((line: { line: number }) => line.line).sort()).toEqual([2, 3, 5]);
    expect(await item(shop, ids.BUTTER!)).toMatchObject({ price: 44, stock: 3 });
    expect(await item(shop, ids.SALT!)).toMatchObject({ price: 28 });
  });

  it("asks which column is which when it can't tell, then listens", async () => {
    const list = "Tata Salt 1 kg,27\nAmul Butter 500 g,43";
    const asked = (await read(shop, list)).body.data;
    expect(asked).toMatchObject({ needsColumns: true, lines: [], headings: [{ title: "Column 1", example: "Tata Salt 1 kg" }, { title: "Column 2", example: "27" }] });
    const { lines } = (await read(shop, list, { columns: JSON.stringify({ name: 0, price: 1 }) })).body.data;
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ price: 27, match: { variantId: ids.SALT } });
    expect((await read(shop, list, { columns: "{oops" })).status).toBe(400);
  });

  it("takes a photo and size from the catalog when the barcode is there", async () => {
    const industry = await prisma.industry.findFirstOrThrow();
    const code = `list-${Date.now()}`;
    const barcode = `88${String(Date.now()).slice(-11)}`;
    await prisma.masterCatalogItem.create({
      data: { industryId: industry.id, code, slug: code, canonicalName: "Catalog Biscuit", productType: "SIMPLE", defaultTrackMethod: "PIECE", searchText: "catalog biscuit", variantTemplates: { create: { code: "100G", name: "100 g", barcode } } },
    });
    const { lines } = (await read(shop, `Item,Barcode,Rate\nBISC 100,${barcode},10`)).body.data;
    expect(lines[0]).toMatchObject({ match: null, catalogName: "Catalog Biscuit 100 g", problem: null });
    expect((await apply(shop, toLines(lines))).body.data).toMatchObject({ added: 1, failed: [] });
    expect(await prisma.productVariant.findFirstOrThrow({ where: { organizationId: shop.organizationId, barcode }, include: { product: true } })).toMatchObject({ product: { name: "Catalog Biscuit" } });
  });

  it("staff can't, another shop's branch can't, and a photo is no list", async () => {
    const staff = await addMember(shop, "STAFF");
    const staffToken = typeof staff === "string" ? staff : (staff as { token: string }).token;
    expect((await read(shop, "Item,Rate\nx,1", {}, staffToken)).status).toBe(403);
    const other = await createShop(area());
    expect((await read(shop, "Item,Rate\nx,1", { branchId: other.branchId })).status).toBeGreaterThanOrEqual(400);
    expect((await apply(shop, [{ line: 2, variantId: ids.SALT, price: 5 }], other.branchId)).status).toBeGreaterThanOrEqual(400);
    expect((await read(shop, "<html>")).status).toBe(400);
  });
});
