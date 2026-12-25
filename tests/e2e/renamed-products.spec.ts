/** Correcting a product's or a size's name: customers see the new one, never the old one next to it. */
import request from "supertest";
import { describe, expect, it } from "vitest";

import { app } from "../../src/app";
import { areaMaker, asShop, createShop, INTERNAL_TOKEN, type Shop } from "../helpers/goods-payment";

const area = areaMaker({ lat: 21.1458, lng: 79.0882 }); // Nagpur, this file only

async function customerSees(shop: Shop) {
  const res = await request(app).get(`/api/internal/marketplace/organizations/${shop.organizationId}/catalog/${shop.productId}`)
    .query({ branchId: shop.branchId }).set("x-internal-service-token", INTERNAL_TOKEN);
  expect(res.status).toBe(200);
  const product = res.body.data.item;
  return { product: product.name, size: product.variants[0].name };
}

describe("renamed products", () => {
  it("a corrected product name isn't left behind as its size", async () => {
    const shop = await createShop(area());
    const { call } = asShop(shop);
    const path = `/products/${shop.productId}`;
    await call("patch", path, { name: "Gold Tea" });
    await call("patch", `${path}/variants/${shop.variantId}`, { name: "Gold Tea" });
    await call("patch", path, { name: "Gold Tea Premium" });
    expect(await customerSees(shop)).toEqual({ product: "Gold Tea Premium", size: "Gold Tea Premium" });
  });

  it("a real size stays when the product is renamed, and a corrected size replaces the old one", async () => {
    const shop = await createShop(area());
    const { call } = asShop(shop);
    const path = `/products/${shop.productId}`;
    const size = (name: string, more = {}) => call("patch", `${path}/variants/${shop.variantId}`, { name, ...more });
    await size("1 kg");
    await call("patch", path, { name: "Basmati rice" });
    expect(await customerSees(shop)).toEqual({ product: "Basmati rice", size: "1 kg" });

    // The website sends the translations it loaded along with the new name.
    const loaded = (await call("get", path)).body.data.variants[0].translations.map(({ language, name }: { language: string; name: string }) => ({ language, name }));
    expect((await size("2 kg", { translations: loaded })).status).toBe(200);
    expect(await customerSees(shop)).toEqual({ product: "Basmati rice", size: "2 kg" });

    // A translation the shop itself changes is kept.
    await size("5 kg", { translations: [{ language: "HI", name: "पाँच किलो" }] });
    const rows = (await call("get", path)).body.data.variants[0].translations as Array<{ language: string; name: string }>;
    expect(rows.find((row) => row.language === "HI")?.name).toBe("पाँच किलो");
    expect(rows.filter((row) => /[12] kg/.test(row.name))).toEqual([]);

    // No size after all: it takes the product's name, which customers aren't shown twice.
    await size("");
    expect(await customerSees(shop)).toEqual({ product: "Basmati rice", size: "Basmati rice" });
  });

  it("the name typed in the website's form wins over the translations it loaded", async () => {
    const shop = await createShop(area());
    const { call } = asShop(shop);
    const path = `/products/${shop.productId}`;
    await call("patch", path, { name: "Amul Buter" });
    const loaded = (await call("get", path)).body.data.translations.map(({ language, name }: { language: string; name: string }) => ({ language, name }));
    await call("patch", path, { name: "Amul Butter", translations: loaded });
    expect((await customerSees(shop)).product).toBe("Amul Butter");
    // An English name retyped on purpose is kept.
    await call("patch", path, { name: "Amul Butter 2", translations: [{ language: "EN", name: "Amul Butter Two" }] });
    expect((await customerSees(shop)).product).toBe("Amul Butter Two");
  });

  it("categories, brands, units and suppliers show their new name too", async () => {
    const shop = await createShop(area());
    const { call } = asShop(shop);
    for (const [path, create, renamed] of [
      ["/categories", { name: "Snaks", description: "Old" }, "Snacks"],
      ["/brands", { name: "Amull" }, "Amul"],
      ["/units", { code: "TRY", name: "Trey", symbol: "tr", allowsDecimal: false }, "Tray"],
      ["/suppliers", { name: "Wholsale" }, "Wholesale"],
    ] as const) {
      const made = (await call("post", path, create)).body.data;
      const loaded = made.translations.map(({ language, name }: { language: string; name: string }) => ({ language, name }));
      // With the loaded translations (website) and without (shop app).
      const site = await call("patch", `${path}/${made.id}`, { name: renamed, translations: loaded });
      expect([path, site.status, site.body.data?.displayName]).toEqual([path, 200, renamed]);
      const phone = await call("patch", `${path}/${made.id}`, { name: `${renamed} 2` });
      expect(phone.body.data.displayName).toBe(`${renamed} 2`);
    }
  });
});
