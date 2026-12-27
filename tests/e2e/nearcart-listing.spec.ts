// GET /shop-status puts an unlisted shop on NearCart (waiting for approval). NearCart is stubbed at
// `fetch`; the branches are real rows.
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/config/prisma";
import { getShopStatus } from "../../src/modules/shop-status/shop-status.service";
import { getSuperAdminToken } from "../helpers/auth";
import { createOrgWithGeoBranch } from "../helpers/catalog";
import { addMember, type Shop } from "../helpers/goods-payment";

const ALL = { scope: "ALL", branchIds: [] };
type Listing = Record<string, unknown> & { branchId: string };

function fakeNearCart(options: { putStatus?: number; older?: boolean } = {}) {
  const listings = new Map<string, { body: Listing; approvalStatus: string; updatedAt: Date; syncedAt: Date | null }>();
  const puts: Listing[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: { method: string; body?: string }) => {
      if (init.method === "PUT") {
        const body = JSON.parse(init.body!) as Listing;
        puts.push(body);
        if (options.putStatus) return new Response("{}", { status: options.putStatus });
        listings.set(body.branchId, { body, approvalStatus: listings.get(body.branchId)?.approvalStatus ?? "PENDING", updatedAt: new Date(), syncedAt: new Date() });
        return new Response("{}", { status: 200 });
      }
      const items = [...listings].map(([inventoryBranchId, row]) => ({
        shopId: `inv-${inventoryBranchId}`,
        inventoryBranchId,
        todayStatus: "PENDING_CONFIRMATION",
        approvalStatus: row.approvalStatus,
        updatedAt: row.updatedAt.toISOString(),
        ...(options.older ? {} : { listingSyncedAt: row.syncedAt?.toISOString() ?? null }),
      }));
      return new Response(JSON.stringify({ items }), { status: 200, headers: { "Content-Type": "application/json" } });
    }),
  );
  return { listings, puts };
}

async function newShop(details: Record<string, unknown> = {}) {
  const { organizationId, branchId } = await createOrgWithGeoBranch(await getSuperAdminToken(), { latitude: 12.3, longitude: 76.6 });
  // The helper's organization comes with an empty first branch of its own.
  await prisma.branch.updateMany({ where: { organizationId, id: { not: branchId } }, data: { isActive: false } });
  await prisma.branch.update({
    where: { id: branchId },
    data: { phone: "9999999999", addressLine1: "1 Market Road", city: "Mysuru", postalCode: "570001", ...details },
  });
  return { organizationId, branchId };
}

describe("NearCart listing for a new shop", () => {
  const url = env.NEARCART_SERVICE_URL;
  beforeEach(() => {
    (env as { NEARCART_SERVICE_URL?: string }).NEARCART_SERVICE_URL = "http://nearcart.test";
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    (env as { NEARCART_SERVICE_URL?: string }).NEARCART_SERVICE_URL = url;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("goes to NearCart again when the shop says it fixed what was asked", async () => {
    const { organizationId, branchId } = await newShop();
    const { listings, puts } = fakeNearCart();
    await getShopStatus(organizationId, ALL);
    const token = await getSuperAdminToken();
    const fixed = (id: string) => request(app).post("/api/shop-status/fixed").set("Authorization", `Bearer ${token}`).set("x-organization-id", organizationId).send({ branchId: id });
    expect((await fixed(branchId)).status).toBe(200);
    expect(puts).toHaveLength(2);
    expect((await fixed("someone-elses")).status).toBe(404);
    listings.get(branchId)!.approvalStatus = "APPROVED";
    expect((await fixed(branchId)).status).toBe(409);
    expect(puts).toHaveLength(2);
  });

  it("is sent once, and again only after an edit, also once it is approved", async () => {
    const { organizationId, branchId } = await newShop();
    const { listings, puts } = fakeNearCart();

    const first = await getShopStatus(organizationId, ALL);
    expect(first.items).toMatchObject([{ inventoryBranchId: branchId, approvalStatus: "PENDING" }]);
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({ organizationId, branchId, city: "Mysuru", pincode: "570001", phone: "9999999999" });

    await getShopStatus(organizationId, ALL);
    expect(puts).toHaveLength(1);

    await prisma.branch.update({ where: { id: branchId }, data: { addressLine1: "2 Market Road", updatedAt: new Date(Date.now() + 5) } });
    await getShopStatus(organizationId, ALL);
    expect(puts).toHaveLength(2);
    expect(puts[1]).toMatchObject({ addressLine1: "2 Market Road" });

    const listing = listings.get(branchId)!;
    listing.approvalStatus = "APPROVED";
    await getShopStatus(organizationId, ALL);
    expect(puts).toHaveLength(2);
    await prisma.branch.update({ where: { id: branchId }, data: { phone: "8888888888", fssaiNumber: "10012345678901", gstin: "24ABCDE1234F1Z5", updatedAt: new Date(Date.now() + 5) } });
    await getShopStatus(organizationId, ALL);
    expect(puts).toHaveLength(3);
    expect(puts[2]).toMatchObject({ phone: "8888888888", fssaiNumber: "10012345678901", gstin: "24ABCDE1234F1Z5" });

    // With one shop, the business's name is what customers see.
    await prisma.organization.update({ where: { id: organizationId }, data: { name: "Ramesh Super Mart", updatedAt: new Date(Date.now() + 5) } });
    await getShopStatus(organizationId, ALL);
    expect(puts).toHaveLength(4);
    expect(puts[3]).toMatchObject({ name: "Ramesh Super Mart" });

    listings.get(branchId)!.approvalStatus = "REJECTED";
    await prisma.branch.update({ where: { id: branchId }, data: { addressLine1: "3 Market Road", updatedAt: new Date(Date.now() + 60_000) } });
    await getShopStatus(organizationId, ALL);
    expect(puts).toHaveLength(4);
  });

  it("a shop approved before details followed is sent once; an older NearCart isn't asked over and over", async () => {
    const { organizationId, branchId } = await newShop();
    const { listings, puts } = fakeNearCart();
    listings.set(branchId, { body: { branchId }, approvalStatus: "APPROVED", updatedAt: new Date(), syncedAt: null });
    await getShopStatus(organizationId, ALL);
    await getShopStatus(organizationId, ALL);
    expect(puts).toHaveLength(1);

    const older = fakeNearCart({ older: true });
    older.listings.set(branchId, { body: { branchId }, approvalStatus: "APPROVED", updatedAt: new Date(0), syncedAt: null });
    await getShopStatus(organizationId, ALL);
    expect(older.puts).toHaveLength(0);
  });

  it("a change in the app goes out at once, and only the owner may change the shop's name", async () => {
    const token = await getSuperAdminToken();
    const { organizationId, branchId } = await newShop();
    const { listings, puts } = fakeNearCart();
    listings.set(branchId, { body: { branchId }, approvalStatus: "APPROVED", updatedAt: new Date(0), syncedAt: new Date() });
    const as = (call: request.Test) => call.set("Authorization", `Bearer ${token}`).set("x-organization-id", organizationId);

    expect((await as(request(app).patch(`/api/branches/${branchId}`)).send({ fssaiNumber: "123" })).status).toBe(400);
    expect((await as(request(app).patch(`/api/branches/${branchId}`)).send({ gstin: "24ABCDE" })).status).toBe(400);
    const saved = await as(request(app).patch(`/api/branches/${branchId}`)).send({ fssaiNumber: "1001 2345 678901", gstin: "24abcde1234f1z5" });
    expect(saved.body.data).toMatchObject({ fssaiNumber: "10012345678901", gstin: "24ABCDE1234F1Z5" });
    await vi.waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toMatchObject({ fssaiNumber: "10012345678901", gstin: "24ABCDE1234F1Z5" });

    expect((await as(request(app).patch("/api/organizations/name")).send({ name: " " })).status).toBe(400);
    expect((await as(request(app).patch("/api/organizations/name")).send({ name: "Ramesh Super Mart" })).status).toBe(200);
    await vi.waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]).toMatchObject({ name: "Ramesh Super Mart" });

    const { token: managerToken } = await addMember({ organizationId } as Shop, "MANAGER");
    const refused = await request(app).patch("/api/organizations/name").set("Authorization", `Bearer ${managerToken}`).set("x-organization-id", organizationId).send({ name: "Mine now" });
    expect(refused.status).toBe(403);
  });

  it("a blurry new photo doesn't replace the one customers see", async () => {
    const { organizationId, branchId } = await newShop({ shopPhotoUrl: "https://example.com/blurry.jpg", shopPhotoClarityOk: false });
    const { listings, puts } = fakeNearCart();
    listings.set(branchId, { body: { branchId }, approvalStatus: "APPROVED", updatedAt: new Date(), syncedAt: null });
    await getShopStatus(organizationId, ALL);
    expect(puts[0]).toMatchObject({ logoImageUrl: null });
    // The admin deciding on a new shop does see it.
    listings.get(branchId)!.approvalStatus = "PENDING";
    listings.get(branchId)!.syncedAt = null;
    await getShopStatus(organizationId, ALL);
    expect(puts[1]).toMatchObject({ logoImageUrl: "https://example.com/blurry.jpg" });
  });

  it("tells the owner what is missing instead of listing a shop nobody can find", async () => {
    const { organizationId } = await newShop({ latitude: null, longitude: null, postalCode: null });
    const { puts } = fakeNearCart();
    await expect(getShopStatus(organizationId, ALL)).rejects.toMatchObject({
      statusCode: 404,
      message: "Add your shop's pincode and location on the map to get listed on NearCart.",
    });
    expect(puts).toHaveLength(0);
  });

  it("skips warehouses and switched-off branches, and only lists branches the member may see", async () => {
    const { organizationId, branchId } = await newShop();
    const base = { organizationId, phone: "9999999999", addressLine1: "5 Side Road", city: "Mysuru", postalCode: "570001", latitude: 12.3, longitude: 76.6 };
    const second = await prisma.branch.create({ data: { ...base, name: "Second", code: "S2", type: "STORE" } });
    await prisma.branch.create({ data: { ...base, name: "Godown", code: "W1", type: "WAREHOUSE" } });
    await prisma.branch.create({ data: { ...base, name: "Shut", code: "S3", type: "STORE", isActive: false } });
    const { puts } = fakeNearCart();

    await getShopStatus(organizationId, { scope: "SELECTED", branchIds: [second.id] });
    expect(puts.map((put) => put.branchId)).toEqual([second.id]);
    await getShopStatus(organizationId, ALL);
    expect(puts.map((put) => put.branchId)).toEqual([second.id, branchId]);
    expect(String(puts[0]!.name)).toMatch(/ · Second$/);
  });

  it("a failed listing does not break the status, and is tried again on the next look", async () => {
    const { organizationId } = await newShop();
    const { puts } = fakeNearCart({ putStatus: 500 });
    const notListed = { statusCode: 404, message: "This shop isn't listed on NearCart yet." };
    await expect(getShopStatus(organizationId, ALL)).rejects.toMatchObject(notListed);
    await expect(getShopStatus(organizationId, ALL)).rejects.toMatchObject(notListed);
    expect(puts).toHaveLength(2);
  });
});
