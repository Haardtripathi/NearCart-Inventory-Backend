/** Editing: a field the shop empties is cleared, one it doesn't send stays, and null is never an error. */
import { describe, expect, it } from "vitest";

import { prisma } from "../../src/config/prisma";
import { areaMaker, asShop, createShop } from "../helpers/goods-payment";

const area = areaMaker({ lat: 19.9975, lng: 73.7898 }); // Nashik, this file only

describe("emptied fields", () => {
  it("a product without description, brand, tax or unit can be saved (what the shop app sends)", async () => {
    const shop = await createShop(area());
    const saved = await asShop(shop).call("patch", `/products/${shop.productId}`, {
      name: "Loose sugar", description: null, productType: "SIMPLE", status: "ACTIVE", categoryId: null, brandId: null, taxRateId: null, primaryUnitId: null,
      trackMethod: "PIECE", trackInventory: true, allowBackorder: false, allowNegativeStock: false,
    });
    expect(saved.status).toBe(200);
    expect(saved.body.data).toMatchObject({ name: "Loose sugar", description: null, brandId: null, taxRateId: null });
  });

  it("a description is cleared in every language, and stays when it isn't sent", async () => {
    const shop = await createShop(area());
    const path = `/products/${shop.productId}`;
    await asShop(shop).call("patch", path, { description: "Old text" });
    expect((await asShop(shop).call("patch", path, { name: "New name" })).body.data.description).toBe("Old text");
    const { data } = (await asShop(shop).call("patch", path, { description: "  " })).body;
    expect(data.description).toBeNull();
    expect((data.translations as Array<{ description: string | null }>).filter((row) => row.description)).toEqual([]);
  });

  it("a wrong MRP and barcode can be removed, and zero is not what they become", async () => {
    const shop = await createShop(area());
    const path = `/products/${shop.productId}/variants/${shop.variantId}`;
    await asShop(shop).call("patch", path, { sellingPrice: 50, mrp: 60, barcode: "8901234567890", weight: 1, reorderLevel: 5 });
    // The price can't go above the printed one …
    expect((await asShop(shop).call("patch", path, { sellingPrice: 70 })).status).toBe(400);
    // … unless that was a mistake.
    const saved = await asShop(shop).call("patch", path, { sellingPrice: 70, mrp: "", barcode: null, weight: "", reorderLevel: "" });
    expect(saved.status).toBe(200);
    const row = await prisma.productVariant.findUniqueOrThrow({ where: { id: shop.variantId } });
    expect([row.mrp, row.barcode, row.weight, Number(row.reorderLevel), Number(row.sellingPrice)]).toEqual([null, null, null, 0, 70]);
  });

  it("customers, suppliers and branches", async () => {
    const shop = await createShop(area());
    const { call } = asShop(shop);
    const customer = (await call("post", "/customers", { name: "Meena", phone: "9812345670", email: "meena@example.com", notes: "Pays late" })).body.data;
    const edited = await call("patch", `/customers/${customer.id}`, { name: "Meena", phone: "9812345670", email: "", notes: "" });
    expect(edited.body.data).toMatchObject({ phone: "9812345670", email: null, notes: null });
    const wrong = await call("patch", `/customers/${customer.id}`, { email: "meena@" });
    expect(wrong.status).toBe(400);
    expect(wrong.body.errors.email).toEqual(["Invalid email"]);

    const supplier = (await call("post", "/suppliers", { name: "Wholesaler", phone: "9812345671", taxNumber: "24AAAAA0000A1Z5" })).body.data;
    expect((await call("patch", `/suppliers/${supplier.id}`, { phone: "", taxNumber: null })).body.data).toMatchObject({ phone: null, taxNumber: null });

    await call("patch", `/branches/${shop.branchId}`, { addressLine2: "Behind the temple", phone: "9812345672" });
    await call("patch", `/branches/${shop.branchId}`, { addressLine2: "", phone: "" });
    const branch = await prisma.branch.findUniqueOrThrow({ where: { id: shop.branchId } });
    // NearCart needs the shop's phone: emptying it changes nothing.
    expect([branch.addressLine2, branch.phone]).toEqual([null, "9812345672"]);
  });
});
