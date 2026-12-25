/** An owner who forgot to close: after two unanswered orders in a row NearCart closes the shop and says so. */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { env } from "../../src/config/env";
import { prisma } from "../../src/config/prisma";
import { sweepExpiredPendingOrders } from "../../src/jobs/order-confirmation-sweep";
import { NOT_ANSWERING_REASON } from "../../src/modules/shop-status/shop-status.service";
import { areaMaker, asShop, createShop, pushOrder, type Shop } from "../helpers/goods-payment";

const area = areaMaker({ lat: 23.05, lng: 72.4 });
const sent: Array<Record<string, unknown>> = [];
let open = true;
const before = env.NEARCART_SERVICE_URL;
env.NEARCART_SERVICE_URL = "http://nearcart.test";
const realFetch = globalThis.fetch;
vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (!url.startsWith("http://nearcart.test")) return realFetch(input, init);
  if (!url.includes("/shops/today-status")) return new Response("{}", { status: 200 });
  if (init?.method === "PATCH") {
    sent.push(JSON.parse(String(init.body)));
    open = false;
  }
  return new Response(JSON.stringify({ items: [{ shopId: "nc-shop", name: "Shop", todayStatus: open ? "OPEN" : "CLOSED" }] }), { status: 200 });
});
afterAll(() => { vi.unstubAllGlobals(); env.NEARCART_SERVICE_URL = before; });
beforeEach(() => { sent.length = 0; open = true; });

async function missOrder(shop: Shop) {
  const { id } = await pushOrder(shop);
  await prisma.salesOrder.update({ where: { id }, data: { confirmationDeadlineAt: new Date(Date.now() - 1000) } });
  await sweepExpiredPendingOrders();
  expect((await prisma.salesOrder.findUniqueOrThrow({ where: { id } })).status).toBe("REJECTED");
}
const alerts = (shop: Shop) => prisma.notificationLog.findMany({ where: { organizationId: shop.organizationId, type: "SHOP_AUTO_CLOSED" } });

describe("a shop that doesn't answer", () => {
  it("is closed after the second missed order, once, with an alert", async () => {
    const shop = await createShop(area());
    await missOrder(shop);
    expect(sent).toEqual([]);
    await missOrder(shop);
    expect(sent).toEqual([{ organizationId: shop.organizationId, branchId: shop.branchId, isOpen: false, reason: NOT_ANSWERING_REASON }]);
    await missOrder(shop); // already on its way when the shop closed
    expect(sent).toHaveLength(1);
    expect(await alerts(shop)).toHaveLength(1);
  });

  it("stays open when the shop answered one in between, even with a no", async () => {
    const shop = await createShop(area());
    await missOrder(shop);
    const { id } = await pushOrder(shop);
    await asShop(shop).call("post", `/sales-orders/${id}/reject`, { rejectionReason: "No milk today" });
    expect((await prisma.salesOrder.findUniqueOrThrow({ where: { id } })).status).toBe("REJECTED");
    await missOrder(shop);
    expect(sent).toEqual([]);
    expect(await alerts(shop)).toEqual([]);
  });
});
