import request from "supertest";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { confirmSalesOrder, createSalesOrder, createTestVariant } from "../helpers/catalog";
import { addMember, createShop, type Shop } from "../helpers/goods-payment";

// Each item sells at ₹25 (createTestVariant).
let shop: Shop;
let otherBranchId: string;
let bread: Awaited<ReturnType<typeof createTestVariant>>;
let milk: Awaited<ReturnType<typeof createTestVariant>>;
let dusty: Awaited<ReturnType<typeof createTestVariant>>;

const get = (path: string, query: Record<string, string> = {}, token = shop.token) =>
  request(app).get(`/api/analytics/${path}`).query(query).set("Authorization", `Bearer ${token}`).set("x-organization-id", shop.organizationId);

async function sell(day: string, item: typeof bread, quantity: number, options: { branchId?: string; status?: "REJECTED" | "RETURNED" } = {}) {
  const id = await createSalesOrder(shop.token, shop.organizationId, options.branchId ?? shop.branchId, { ...item, quantity });
  if (!options.status) await confirmSalesOrder(shop.token, shop.organizationId, id);
  await prisma.salesOrder.update({ where: { id }, data: { createdAt: new Date(day), ...(options.status ? { status: options.status } : {}) } });
}

const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

afterEach(() => {
  vi.useRealTimers();
});

beforeAll(async () => {
  shop = await createShop({ lat: 15.2993, lng: 74.124 });
  const branch = await request(app).post("/api/branches").set("Authorization", `Bearer ${shop.token}`).set("x-organization-id", shop.organizationId).send({ name: `Second ${shop.organizationId}`, type: "STORE" });
  expect(branch.status).toBe(201);
  otherBranchId = branch.body.data.id;
  bread = await createTestVariant(shop.token, shop.organizationId);
  milk = await createTestVariant(shop.token, shop.organizationId);
  dusty = await createTestVariant(shop.token, shop.organizationId);
  await prisma.inventoryBalance.create({ data: { organizationId: shop.organizationId, branchId: shop.branchId, ...dusty, onHand: 4 } });

  await sell("2026-11-09T23:59:00+05:30", bread, 1); // the period before
  await sell("2026-11-10T00:01:00+05:30", bread, 2); // first minute of the period, still the 9th in UTC
  await sell("2026-11-11T18:30:00+05:30", milk, 5);
  await sell("2026-11-11T18:45:00+05:30", bread, 1, { branchId: otherBranchId });
  await sell("2026-11-11T12:00:00+05:30", milk, 8, { status: "REJECTED" });
  await sell("2026-11-11T13:00:00+05:30", milk, 8, { status: "RETURNED" });
  await sell("2026-11-12T00:00:00+05:30", milk, 9); // the day after
});

describe("sales report", () => {
  it("adds up the chosen days in India time and compares with the days before", async () => {
    const response = await get("sales-report", { from: "2026-11-10", to: "2026-11-11" });
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      from: "2026-11-10",
      to: "2026-11-11",
      totals: { sales: 3, revenue: "200.00", averageOrder: "66.67" },
      previous: { from: "2026-11-08", to: "2026-11-09", sales: 1, revenue: "25.00" },
      notCompleted: { REJECTED: 1, CANCELLED: 0, RETURNED: 1 },
      byDay: [
        { date: "2026-11-10", sales: 1, revenue: "50.00" },
        { date: "2026-11-11", sales: 2, revenue: "150.00" },
      ],
      itemsTotal: 2,
    });
    expect(response.body.data.byHour[0]).toBe(1);
    expect(response.body.data.byHour[18]).toBe(2);
    expect(response.body.data.bySource.reduce((sum: number, row: { sales: number }) => sum + row.sales, 0)).toBe(3);
  });

  it("lists the best sellers first, and what is in stock but did not sell", async () => {
    const { items, notSelling } = (await get("sales-report", { from: "2026-11-10", to: "2026-11-11" })).body.data;
    expect(items.map((item: { variantId: string; quantity: number; revenue: string }) => [item.variantId, item.quantity, item.revenue])).toEqual([
      [milk.variantId, 5, "125.00"],
      [bread.variantId, 3, "75.00"],
    ]);
    expect(notSelling).toMatchObject({ total: 1, items: [{ variantId: dusty.variantId, onHand: 4, value: "100.00" }] });
  });

  it("can show one branch", async () => {
    const { totals, notSelling } = (await get("sales-report", { from: "2026-11-10", to: "2026-11-11", branchId: otherBranchId })).body.data;
    expect(totals).toEqual({ sales: 1, revenue: "25.00", averageOrder: "25.00" });
    expect(notSelling.total).toBe(0);
  });

  it("answers for days without sales, and shows the last 30 days when none are chosen", async () => {
    const empty = (await get("sales-report", { from: "2026-01-01", to: "2026-01-03" })).body.data;
    expect(empty.totals).toEqual({ sales: 0, revenue: "0.00", averageOrder: null });
    expect(empty.byDay).toHaveLength(3);
    expect(empty.items).toEqual([]);
    expect((await get("sales-report")).body.data.byDay).toHaveLength(30);
  });

  it("compares today with yesterday up to the same time of day", async () => {
    // Just after midnight "a minute earlier yesterday" would be the day before.
    const now = Math.max(Date.now(), new Date(`${today()}T00:10:00+05:30`).getTime());
    vi.useFakeTimers({ toFake: ["Date"], now });
    const at = (hoursAgo: number) => new Date(now - hoursAgo * 3_600_000).toISOString();
    const before = (await get("sales-report", { from: today(), to: today() })).body.data.previous.sales;
    await sell(at(24.02), bread, 1); // yesterday, a minute earlier than now
    await sell(at(23.98), bread, 1); // yesterday, a minute later than now
    const after = (await get("sales-report", { from: today(), to: today() })).body.data;
    vi.useRealTimers();
    expect(after.previous.sales - before).toBe(1);
  });

  it.each([
    [{ from: "2026-02-30", to: "2026-03-02" }],
    [{ from: "yesterday" }],
    [{ from: "2026-11-11", to: "2026-11-10" }],
    [{ from: "2024-01-01", to: "2026-01-01" }],
  ])("refuses %o", async (query) => {
    expect((await get("sales-report", query)).status).toBe(400);
  });
});

// Found on 2026-12-24: these pages never looked at the branches a member may see.
describe("someone limited to one branch", () => {
  it("only gets the numbers of that branch", async () => {
    const staff = await addMember(shop, "STAFF", { scope: "SELECTED", branchIds: [otherBranchId] });
    const period = { from: "2026-11-10", to: "2026-11-11" };
    expect((await get("sales-report", period, staff.token)).body.data.totals).toMatchObject({ sales: 1, revenue: "25.00" });

    const overview = async (token: string) => (await get("overview", {}, token)).body.data;
    const before = Number((await overview(shop.token)).revenue7d);
    await sell(new Date().toISOString(), milk, 4);
    expect(Number((await overview(shop.token)).revenue7d) - before).toBe(100);
    expect(await overview(staff.token)).toMatchObject({ revenue7d: "0.00", totalOrders: 0 });

    for (const path of ["sales-report", "overview", "reorder-suggestions"]) {
      expect((await get(path, { branchId: shop.branchId }, staff.token)).status, path).toBe(403);
      expect((await get(path, { branchId: otherBranchId }, staff.token)).status, path).toBe(200);
    }
  });
});
