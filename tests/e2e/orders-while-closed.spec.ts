/** An order for later is taken, and then the owner closes the shop for that day: they are told about it. */
import { afterAll, describe, expect, it, vi } from "vitest";

import { env } from "../../src/config/env";
import { indiaDay } from "../../src/utils/deliveryWindow";
import { areaMaker, asShop, createShop, pushOrder, row, type Shop } from "../helpers/goods-payment";

const DAY = 86_400_000;
const area = areaMaker({ lat: 15.8497, lng: 74.4977 }); // Belagavi, this file only
let shopNow: Record<string, unknown> = {};
const before = env.NEARCART_SERVICE_URL;
env.NEARCART_SERVICE_URL = "http://nearcart.test";
const realFetch = globalThis.fetch;
vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
  if (!String(input).startsWith("http://nearcart.test")) return realFetch(input, init);
  if (init?.method === "PATCH") {
    const { holidays, weeklyOffDays, isOpen } = JSON.parse(String(init.body));
    Object.assign(shopNow, holidays && { holidays }, weeklyOffDays && { weeklyOffDays }, isOpen !== undefined && { todayStatus: isOpen ? "OPEN" : "CLOSED" });
  }
  return new Response(JSON.stringify({ items: [{ shopId: "nc-shop", name: "Shop", todayStatus: "OPEN", ...shopNow }] }), { status: 200 });
});
afterAll(() => { vi.unstubAllGlobals(); env.NEARCART_SERVICE_URL = before; });

async function orderAt(shop: Shop, from: Date) {
  const { id } = await pushOrder(shop, {
    extra: { delivery: { deliverFrom: from.toISOString(), deliverUntil: new Date(from.getTime() + 3_600_000).toISOString(), shopAnswersAt: new Date().toISOString() } },
  });
  return id;
}
const waiting = (body: any) => body.data.items[0].ordersWhileClosed.map((order: { id: string }) => order.id);

describe("orders for a time the shop is closed", () => {
  it("are named when a holiday or a weekly day off is planned, and gone once the order is over", async () => {
    const shop = await createShop(area());
    const tomorrow = new Date(Date.now() + DAY);
    const id = await orderAt(shop, tomorrow);
    const soon = await pushOrder(shop); // an order for now is not concerned
    shopNow = { inventoryBranchId: shop.branchId };
    expect(waiting((await asShop(shop).call("get", "/shop-status")).body)).toEqual([]);

    const day = indiaDay(tomorrow.getTime());
    const saved = await asShop(shop).call("patch", "/shop-status/schedule", { holidays: [{ from: day, to: day }] });
    expect(saved.status).toBe(200);
    expect(saved.body.data.items[0].ordersWhileClosed).toEqual([
      { id, orderNumber: (await row(id)).orderNumber, when: expect.stringMatching(/^tomorrow, /) },
    ]);

    shopNow = { inventoryBranchId: shop.branchId, weeklyOffDays: [new Date(`${day}T00:00:00Z`).getUTCDay()] };
    expect(waiting((await asShop(shop).call("get", "/shop-status")).body)).toEqual([id]);

    // Another branch's closing says nothing about this one.
    shopNow = { ...shopNow, inventoryBranchId: "another-branch" };
    expect(waiting((await asShop(shop).call("get", "/shop-status")).body)).toEqual([]);

    shopNow = { ...shopNow, inventoryBranchId: shop.branchId };
    await asShop(shop).call("post", `/sales-orders/${id}/reject`, { rejectionReason: "Closed that day" });
    expect(waiting((await asShop(shop).call("get", "/shop-status")).body)).toEqual([]);
    expect(soon.id).toBeTruthy();
  });

  it("today counts what the owner said today, not the plan", async () => {
    const shop = await createShop(area());
    const id = await orderAt(shop, new Date(Date.now() + 60_000));
    const today = indiaDay(Date.now());
    shopNow = { inventoryBranchId: shop.branchId, holidays: [{ from: today, to: today }] };
    expect(waiting((await asShop(shop).call("get", "/shop-status")).body)).toEqual([]);
    expect(waiting((await asShop(shop).call("patch", "/shop-status", { isOpen: false })).body)).toEqual([id]);
  });
});
