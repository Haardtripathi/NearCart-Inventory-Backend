// GET /shop-status puts an unlisted shop on NearCart (waiting for approval). NearCart is stubbed at
// `fetch`; the branches are real rows.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { env } from "../../src/config/env";
import { prisma } from "../../src/config/prisma";
import { getShopStatus } from "../../src/modules/shop-status/shop-status.service";
import { getSuperAdminToken } from "../helpers/auth";
import { createOrgWithGeoBranch } from "../helpers/catalog";

const ALL = { scope: "ALL", branchIds: [] };
type Listing = Record<string, unknown> & { branchId: string };

function fakeNearCart(options: { putStatus?: number } = {}) {
  const listings = new Map<string, { body: Listing; approvalStatus: string; updatedAt: Date }>();
  const puts: Listing[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: { method: string; body?: string }) => {
      if (init.method === "PUT") {
        const body = JSON.parse(init.body!) as Listing;
        puts.push(body);
        if (options.putStatus) return new Response("{}", { status: options.putStatus });
        listings.set(body.branchId, { body, approvalStatus: "PENDING", updatedAt: new Date() });
        return new Response("{}", { status: 200 });
      }
      const items = [...listings].map(([inventoryBranchId, row]) => ({
        shopId: `inv-${inventoryBranchId}`,
        inventoryBranchId,
        todayStatus: "PENDING_CONFIRMATION",
        approvalStatus: row.approvalStatus,
        updatedAt: row.updatedAt.toISOString(),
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

  it("is sent once, again only after an edit while waiting, and never after the decision", async () => {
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

    listings.get(branchId)!.approvalStatus = "APPROVED";
    await prisma.branch.update({ where: { id: branchId }, data: { addressLine1: "3 Market Road", updatedAt: new Date(Date.now() + 60_000) } });
    await getShopStatus(organizationId, ALL);
    expect(puts).toHaveLength(2);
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
