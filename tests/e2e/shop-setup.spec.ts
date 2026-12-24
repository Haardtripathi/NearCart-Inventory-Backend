// GET /shop-status/setup: what a new shop still has to do before customers can buy from it.
import request from "supertest";
import { describe, expect, it, vi } from "vitest";

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import * as otp from "../../src/utils/otp";
import { getSuperAdminToken } from "../helpers/auth";
import { createOrgWithGeoBranch, createTestVariant } from "../helpers/catalog";

async function setup(token: string, organizationId: string) {
  const response = await request(app).get("/api/shop-status/setup").set("Authorization", `Bearer ${token}`).set("x-organization-id", organizationId);
  expect(response.status).toBe(200);
  return response.body.data;
}

describe("getting a new shop ready", () => {
  it("follows the shop from an empty account to something customers can buy", async () => {
    const token = await getSuperAdminToken();
    const { organizationId, branchId } = await createOrgWithGeoBranch(token, { latitude: 12.3, longitude: 76.6 });
    await prisma.branch.updateMany({ where: { organizationId, id: { not: branchId } }, data: { isActive: false } });
    await prisma.organization.update({ where: { id: organizationId }, data: { phone: null } });
    await prisma.branch.update({ where: { id: branchId }, data: { type: "STORE", phone: null, addressLine1: null, city: null, postalCode: null, latitude: null, longitude: null } });

    expect(await setup(token, organizationId)).toEqual({
      photo: false,
      missing: ["phone number", "address", "pincode", "location on the map"],
      products: 0,
      priced: false,
      onSale: false,
    });

    await prisma.branch.update({
      where: { id: branchId },
      data: { phone: "9999999999", addressLine1: "1 Market Road", city: "Mysuru", postalCode: "570001", latitude: 12.3, longitude: 76.6, shopPhotoUrl: "https://example.test/shop.jpg" },
    });
    expect(await setup(token, organizationId)).toEqual({ photo: true, missing: [], products: 0, priced: false, onSale: false });

    const { productId, variantId } = await createTestVariant(token, organizationId);
    await prisma.product.update({ where: { id: productId }, data: { allowNegativeStock: false } });
    expect(await setup(token, organizationId)).toMatchObject({ products: 1, priced: true, onSale: false });

    await prisma.inventoryBalance.upsert({
      where: { organizationId_branchId_variantId: { organizationId, branchId, variantId } },
      create: { organizationId, branchId, productId, variantId, onHand: 5 },
      update: { onHand: 5 },
    });
    expect(await setup(token, organizationId)).toMatchObject({ products: 1, onSale: true });

    // In stock but without a price: customers are not shown it.
    await prisma.productVariant.update({ where: { id: variantId }, data: { sellingPrice: 0 } });
    expect(await setup(token, organizationId)).toMatchObject({ products: 1, priced: false, onSale: false });
  });

  it("has nothing to say about a business that only has a warehouse", async () => {
    const token = await getSuperAdminToken();
    const { organizationId } = await createOrgWithGeoBranch(token, { latitude: 12.3, longitude: 76.6 });
    await prisma.branch.updateMany({ where: { organizationId }, data: { type: "WAREHOUSE" } });
    expect(await setup(token, organizationId)).toBeNull();
  });

  it("says so when the first sign-up code could not be sent", async () => {
    const industry = await prisma.industry.findFirstOrThrow({ where: { isActive: true } });
    const signUp = () =>
      request(app)
        .post("/api/auth/register-organization-owner")
        .send({
          fullName: "New Owner",
          email: `setup-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@example.test`,
          password: "Password@123",
          name: "New Shop",
          primaryIndustryId: industry.id,
          firstBranch: { name: "Main shop", type: "STORE" },
        });

    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const issue = vi.spyOn(otp, "issueOtp").mockRejectedValueOnce(new Error("no mail today"));
    const failed = await signUp();
    expect(failed.status).toBe(201);
    expect(failed.body.data).toMatchObject({ requiresEmailVerification: true, codeSent: false });

    issue.mockResolvedValueOnce("123456");
    expect((await signUp()).body.data).toMatchObject({ requiresEmailVerification: true, codeSent: true });
    vi.restoreAllMocks();
  });
});
