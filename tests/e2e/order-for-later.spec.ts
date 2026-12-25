/** "Order for later": the shop hears at the right moments, and a driver comes shortly before the hour. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const pushes: Array<{ title: string; body: string }> = [];
vi.mock("../../src/services/push-notification.service", async (original) => ({
  ...(await original<object>()),
  sendPushToOrgStaff: async (_org: string, message: { title: string; body: string }) => void pushes.push(message),
}));

import { prisma } from "../../src/config/prisma";
import { callShopsForLaterOrders, remindUnpackedOrders, sweepExpiredPendingOrders } from "../../src/jobs/order-confirmation-sweep";
import { runDispatch } from "../../src/modules/dispatch/dispatch.service";
import { windowText } from "../../src/utils/deliveryWindow";
import { INTERNAL_TOKEN, areaMaker, asShop, createShop, newDriver, pushOrder, row, type Shop } from "../helpers/goods-payment";
import request from "supertest";
import { app } from "../../src/app";

const area = areaMaker({ lat: 26.85, lng: 80.95 });
const MIN = 60_000;
const inMinutes = (minutes: number) => new Date(Date.now() + minutes * MIN);

function orderFor(shop: Shop, from: Date, shopAnswersAt = new Date()) {
  return pushOrder(shop, {
    extra: {
      delivery: {
        deliverFrom: from.toISOString(),
        deliverUntil: new Date(from.getTime() + 60 * MIN).toISOString(),
        shopAnswersAt: shopAnswersAt.toISOString(),
      },
    },
  });
}
/** Lets time pass for one order: everything it waits for moves closer. */
async function pass(id: string, minutes: number) {
  const order = await row(id);
  const back = (date: Date | null) => date && new Date(date.getTime() - minutes * MIN);
  await prisma.salesOrder.update({
    where: { id },
    data: {
      deliverFrom: back(order.deliverFrom), deliverUntil: back(order.deliverUntil), shopCallAt: back(order.shopCallAt),
      confirmationDeadlineAt: back(order.confirmationDeadlineAt), readyAt: back(order.readyAt), confirmedAt: back(order.confirmedAt),
    },
  });
}
const confirm = (shop: Shop, id: string) => asShop(shop).call("post", `/sales-orders/${id}/confirm`);
const ready = (shop: Shop, id: string, body: object = {}) => asShop(shop).call("patch", `/sales-orders/${id}/mark-ready`, body);
const aboutId = async (id: string) => {
  const { orderNumber } = await row(id);
  return pushes.filter((push) => push.body.includes(orderNumber));
};
const external = (id: string) =>
  request(app).get(`/api/internal/marketplace/sales-orders/by-external/${id}`).set("x-internal-service-token", INTERNAL_TOKEN);

beforeEach(() => { pushes.length = 0; });

describe("ordered while the shop is closed", () => {
  it("stays quiet until opening, then gives the shop half an hour", async () => {
    const shop = await createShop(area());
    const { id } = await orderFor(shop, inMinutes(600), inMinutes(480));
    expect(await aboutId(id)).toEqual([]);
    expect(await prisma.notificationLog.count({ where: { organizationId: shop.organizationId, type: "NEW_ORDER" } })).toBe(1);

    await callShopsForLaterOrders();
    await sweepExpiredPendingOrders();
    expect((await row(id)).status).toBe("PENDING");
    expect(await aboutId(id)).toEqual([]);

    await pass(id, 481);
    await callShopsForLaterOrders();
    await callShopsForLaterOrders();
    const told = await aboutId(id);
    expect(told).toHaveLength(1);
    expect(told[0]!.title).toMatch(/^New order for /);
    const left = (await row(id)).confirmationDeadlineAt!.getTime() - Date.now();
    expect(Math.round(left / MIN)).toBe(29);

    await pass(id, 31);
    await sweepExpiredPendingOrders();
    expect((await row(id)).status).toBe("REJECTED");
  });

  it("still lets the shop answer when the server slept through the opening", async () => {
    const shop = await createShop(area());
    const { id } = await orderFor(shop, inMinutes(600), inMinutes(480));
    await pass(id, 530);
    await callShopsForLaterOrders();
    await sweepExpiredPendingOrders();
    expect((await row(id)).status).toBe("PENDING");
    expect(await aboutId(id)).toHaveLength(1);
  });

  it("only says 'pack' when the shop accepted it before opening", async () => {
    const shop = await createShop(area());
    const { id } = await orderFor(shop, inMinutes(600), inMinutes(480));
    expect((await confirm(shop, id)).status).toBe(200);
    await pass(id, 481);
    await callShopsForLaterOrders();
    expect(await aboutId(id)).toEqual([]);

    await pass(id, 75);
    await callShopsForLaterOrders();
    await pass(id, 31);
    await callShopsForLaterOrders();
    await callShopsForLaterOrders();
    expect((await aboutId(id)).map((push) => push.title)).toEqual(["Time to pack an order", "Is this order packed?"]);
  });
});

describe("ordered for later while the shop is open", () => {
  it("rings at once, names the hour, and skips the usual 'is it packed' reminder", async () => {
    const shop = await createShop(area());
    const from = inMinutes(300);
    const { id, externalOrderId } = await orderFor(shop, from);
    const [first] = await aboutId(id);
    expect(first!.title).toBe(`New order for ${windowText({ deliverFrom: from, deliverUntil: new Date(from.getTime() + 60 * MIN) })}`);
    expect((await confirm(shop, id)).status).toBe(200);

    await prisma.salesOrder.update({ where: { id }, data: { confirmedAt: inMinutes(-15.5) } });
    await remindUnpackedOrders();
    expect(await aboutId(id)).toHaveLength(1);

    // The customer can't cancel "because it isn't packed" before the hour has come.
    await prisma.salesOrder.update({ where: { id }, data: { confirmedAt: inMinutes(-40) } });
    const { body } = await external(externalOrderId);
    expect(body.data.notPackedCancelAt).toBe((await row(id)).deliverFrom!.toISOString());
  });
});

describe("the driver of an order for later", () => {
  it("is called 20 minutes before the hour, not when it's packed", async () => {
    const shop = await createShop(area());
    const driver = await newDriver(shop);
    const { id } = await orderFor(shop, inMinutes(200));
    await confirm(shop, id);
    const packed = await ready(shop, id);
    expect(packed.status, JSON.stringify(packed.body)).toBe(200);
    expect(Math.round((Date.parse(packed.body.data.driverCalledAt) - Date.now()) / MIN)).toBe(180);

    await runDispatch("test");
    const again = await asShop(shop).call("post", `/sales-orders/${id}/dispatch`, { dispatchMode: "NEARCART" });
    expect(again.status).toBe(200);
    expect((await row(id)).assignedDriverId).toBeNull();
    expect((await aboutId(id)).map((push) => push.title)).not.toContain("Driver auto-assignment failed");

    await pass(id, 181);
    await runDispatch("test");
    expect((await row(id)).assignedDriverId).toBe(driver.driverId);
  });

  it("says so when nobody is free by then", async () => {
    const shop = await createShop(area());
    const { id } = await orderFor(shop, inMinutes(200));
    await confirm(shop, id);
    await ready(shop, id);
    await pass(id, 186);
    pushes.length = 0;
    await callShopsForLaterOrders();
    expect((await aboutId(id)).map((push) => push.title)).toEqual(["Driver auto-assignment failed"]);
  });

  it("asks the shop for its own driver when it's time to leave", async () => {
    const shop = await createShop(area());
    const { id } = await orderFor(shop, inMinutes(200));
    await confirm(shop, id);
    expect((await ready(shop, id, { dispatchMode: "OWN_DRIVER" })).status).toBe(200);
    pushes.length = 0;
    await callShopsForLaterOrders();
    expect(await aboutId(id)).toEqual([]);
    await pass(id, 181);
    await callShopsForLaterOrders();
    expect((await aboutId(id)).map((push) => push.title)).toEqual(["Pick a driver"]);
  });

  it("still needs a named driver when the order goes out now", async () => {
    const shop = await createShop(area());
    const { id } = await pushOrder(shop);
    await confirm(shop, id);
    expect((await ready(shop, id, { dispatchMode: "OWN_DRIVER" })).status).toBe(400);
  });
});

describe("the text of the hour", () => {
  const at = (time: string) => new Date(`${time}:00+05:30`);
  const now = at("2026-12-25T21:00").getTime();
  const text = (from: string, until: string) => windowText({ deliverFrom: at(from), deliverUntil: at(until) }, now);
  it("is short and says the day", () => {
    expect(text("2026-12-25T22:00", "2026-12-25T23:00")).toBe("today, 10–11 PM");
    expect(text("2026-12-26T11:00", "2026-12-26T12:00")).toBe("tomorrow, 11 AM–12 PM");
    expect(text("2026-12-28T08:00", "2026-12-28T09:00")).toBe("Mon 28 Dec, 8–9 AM");
    expect(windowText({ deliverFrom: null, deliverUntil: null })).toBeNull();
  });
});
