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
  ])("finds the right products for %s", async (text, expected) => {
    expect(await search(text)).toEqual(expected);
  });
});
