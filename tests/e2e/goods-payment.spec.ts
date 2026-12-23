/**
 * The driver pays the shop for the goods at pickup and keeps what the customer pays (CASH_FLOW_PLAN.md):
 * the normal way, everything that can go wrong with the money, and the switch.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

const cloud = vi.hoisted(() => ({ upload: vi.fn(), remove: vi.fn() }));
vi.mock("../../src/modules/uploads/uploads.service", async (original) => ({
  ...(await original<typeof import("../../src/modules/uploads/uploads.service")>()),
  uploadImageToCloudinary: cloud.upload,
  deleteCloudinaryImage: cloud.remove,
}));
vi.mock("../../src/services/order-event-webhook.service", () => ({ notifyOrderEvent: vi.fn(async () => undefined) }));

import sharp from "sharp";

import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/config/prisma";
import { apiRateLimiter } from "../../src/middlewares/rateLimit.middleware";
import { expireUnacceptedOffers, sweepStaleDriverAssignments } from "../../src/modules/driver-orders/driver-orders.service";
import { runDispatch } from "../../src/modules/dispatch/dispatch.service";
import { sweepGoodsPayments } from "../../src/modules/goods-payments/goods-payments.service";
import { weekStartOf } from "../../src/modules/goods-payments/driver-weeks.service";
import { notifyOrderEvent } from "../../src/services/order-event-webhook.service";
import { driverAssignmentKey } from "../../src/utils/driverAssignment";
import { confirmSalesOrder, markSalesOrderReady } from "../helpers/catalog";
import { setDriverAvailability } from "../helpers/driver";
import { offsetCoords } from "../helpers/geo";
import {
  addMember, areaMaker, asAdmin, asDriver, asShop, confirmedOrder, createShop, FEE, INTERNAL_TOKEN, newDriver, payments, phone, PRICE,
  pushOrder, readyOrder, row, type OrderOptions,
} from "../helpers/goods-payment";
import { uniqueSuffix } from "../helpers/ids";

// Kochi — dedicated to this file (every geo spec has its own far-apart city).
const nextArea = areaMaker({ lat: 9.9312, lng: 76.2673 });
const HOUR = 60 * 60_000;

beforeEach(async () => {
  env.DRIVER_GOODS_PAYMENT_ENABLED = true;
  if ("resetKey" in apiRateLimiter) {
    await apiRateLimiter.resetKey("127.0.0.1");
    await apiRateLimiter.resetKey("::ffff:127.0.0.1");
  }
  cloud.upload.mockReset().mockImplementation(async () => ({ url: `https://photos.test/${uniqueSuffix()}.jpg` }));
  cloud.remove.mockReset().mockResolvedValue(true);
});
afterEach(() => {
  env.DRIVER_GOODS_PAYMENT_ENABLED = false;
  env.DRIVER_PHOTOS_REQUIRED = false;
  vi.restoreAllMocks();
});

/** One order of 500 for goods, with its driver, who accepted it. */
async function offered(options: OrderOptions = {}) {
  const shop = await createShop(nextArea());
  const driver = await newDriver(shop);
  const id = await readyOrder(shop, options);
  expect((await row(id)).assignedDriverId).toBe(driver.driverId);
  const d = asDriver(driver);
  await d.accept(id);
  return { shop, driver, id, d, s: asShop(shop), admin: asAdmin(shop.token) };
}

/** The same, paid to the shop. */
async function paid(options: OrderOptions = {}) {
  const setup = await offered(options);
  expect((await setup.d.pay([setup.id], (options.quantity ?? 10) * PRICE)).status).toBe(200);
  return setup;
}

const onlyPayment = async (id: string) => {
  const all = await payments(id);
  expect(all).toHaveLength(1);
  return all[0]!;
};
const code = (response: { status: number; body: { errors?: { code?: string } } }) => [response.status, response.body.errors?.code];

describe("driver pays the shop at pickup", () => {
  it("offer, pay, shop says yes, pickup, deliver, week", async () => {
    const shop = await createShop(nextArea());
    const driver = await newDriver(shop);
    const [d, s] = [asDriver(driver), asShop(shop)];
    const id = await readyOrder(shop);

    // Known before accepting.
    const [offer] = await d.orders();
    expect(offer).toMatchObject({
      cashNeeded: 500, amountToCollect: 530,
      goodsPayment: { paymentId: null, mode: "AT_PICKUP", amount: 500, status: "DUE", method: null, refund: null, paidTogether: null },
    });
    const trip = await d.trip();
    expect(trip.cashNeeded).toBe(500);
    expect(trip.stops.map((stop: { kind: string; goodsAmount: number }) => [stop.kind, stop.goodsAmount])).toEqual([["PICKUP", 500], ["DROP", 0]]);

    expect(code(await d.pay([id], 500))).toEqual([409, "NOT_ACCEPTED"]);
    await d.accept(id);
    const refused = await d.step(id, "pickup");
    expect(code(refused)).toEqual([409, "GOODS_PAYMENT_REQUIRED"]);
    expect(refused.body.errors.amount).toBe(500);
    expect(refused.body.message).toContain("₹500");

    const wrong = await d.pay([id], 480);
    expect(code(wrong)).toEqual([409, "GOODS_AMOUNT_CHANGED"]);
    expect(wrong.body.errors.amount).toBe(500);
    const other = asDriver(await newDriver(shop));
    expect((await other.pay([id], 500)).status).toBe(404);
    expect(code(await s.answer(id, true))).toEqual([409, "GOODS_NOT_PAID"]);

    // Two taps at once and a repeat after a lost reply: one payment.
    const taps = await Promise.all([d.pay([id], 500), d.pay([id], 500)]);
    expect(taps.map((tap) => tap.status)).toEqual([200, 200]);
    const again = await d.pay([id], 500);
    expect(again.body.data).toMatchObject({ amount: 500, method: "CASH", orders: [{ id, goodsPayment: { status: "PAID", amount: 500 } }] });
    expect((await onlyPayment(id)).events.map((event) => event.type)).toEqual(["PAID"]);

    expect((await s.order(id)).goodsPayment).toMatchObject({ status: "PAID", method: "CASH" });
    const list = await s.money();
    expect(list.items).toMatchObject([{ order: { id }, driver: { id: driver.driverId }, amount: 500, todo: "ANSWER", withNearCart: false }]);
    expect(list.totals).toEqual({ waitingForAnswer: 500, owedAfterDelivery: 0, refundsToGive: 0 });

    // Two staff phones: one answer.
    const answers = await Promise.all([s.answer(id, true), s.answer(id, true)]);
    expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
    expect(answers[0]!.body.data).toMatchObject({ id, goodsPayment: { status: "RECEIVED" } });
    expect(code(await s.answer(id, false))).toEqual([409, "GOODS_ALREADY_RECEIVED"]);
    expect((await onlyPayment(id)).events.map((event) => event.type)).toEqual(["PAID", "RECEIVED"]);
    expect((await s.money()).items).toEqual([]);
    expect((await s.money("?state=all")).items).toHaveLength(1);

    expect((await d.orders())[0]).toMatchObject({ cashNeeded: 0, goodsPayment: { status: "RECEIVED" } });
    expect((await d.step(id, "pickup")).status).toBe(200);
    expect((await d.orders())[0].amountToCollect).toBe(530);
    const delivered = await d.step(id, "deliver");
    expect(delivered.status).toBe(200);
    expect(delivered.body.data.goodsPayment.status).toBe("RECEIVED");

    const done = await row(id);
    const fare = Number(done.driverDeliveryFee);
    expect(Number(done.driverCollectedAmount)).toBe(530);
    const cash = await d.cash();
    expect(cash).toMatchObject({ owedToShops: [], refundsDue: [], previousWeeks: [] });
    expect(cash.week).toMatchObject({ start: weekStartOf(new Date()), deliveryCollected: FEE, earned: fare, settledAt: null });
    expect(cash.week.balance).toBeCloseTo(fare - FEE, 2);
  });

  it("the shop says no: pay again before pickup; after pickup NearCart decides", async () => {
    const { id, d, s, admin } = await paid();
    expect((await s.answer(id, false)).status).toBe(200);
    expect(code(await d.step(id, "pickup"))).toEqual([409, "GOODS_PAYMENT_NOT_RECEIVED"]);
    expect((await d.orders())[0]).toMatchObject({ cashNeeded: 500, goodsPayment: { status: "NOT_RECEIVED" } });
    expect((await onlyPayment(id)).disputedAt).toBeNull();

    // Paid again: enough to leave, even when nobody at the shop looks at the phone.
    expect((await d.pay([id], 500, "UPI")).status).toBe(200);
    expect((await d.step(id, "pickup")).status).toBe(200);
    expect((await s.answer(id, false)).status).toBe(200);
    const dispute = await admin.dispute(id);
    expect(dispute).toMatchObject({ reason: "NOT_RECEIVED", amount: 500, method: "UPI", outcomes: ["PAID", "NOT_PAID"] });
    expect(dispute.events.map((event: { type: string }) => event.type)).toEqual(["PAID", "NOT_RECEIVED", "PAID", "NOT_RECEIVED", "SENT_TO_ADMIN"]);
    expect((await d.step(id, "deliver")).status).toBe(200);
    expect((await d.cash()).owedToShops).toMatchObject([{ amount: 500, orders: [{ id, status: "NOT_RECEIVED" }] }]);

    // The shop finds the money after all.
    expect((await s.answer(id, true)).status).toBe(200);
    expect(await admin.dispute(id)).toBeUndefined();
    expect((await d.cash()).owedToShops).toEqual([]);
  });

  it("no answer for a day: NearCart decides, and 'not paid' makes the driver pay", async () => {
    const { id, d, s, admin } = await paid();
    expect((await d.step(id, "pickup")).status).toBe(200);
    await sweepGoodsPayments(new Date(Date.now() + 23 * HOUR));
    expect(await admin.dispute(id)).toBeUndefined();
    await sweepGoodsPayments(new Date(Date.now() + 25 * HOUR));
    await sweepGoodsPayments(new Date(Date.now() + 26 * HOUR));
    const dispute = await admin.dispute(id);
    expect(dispute).toMatchObject({ reason: "NO_ANSWER", status: "PAID" });
    expect(dispute.events.filter((event: { type: string }) => event.type === "SENT_TO_ADMIN")).toHaveLength(1);
    expect((await s.money()).items[0]).toMatchObject({ withNearCart: true, todo: "ANSWER" });

    expect((await d.step(id, "deliver")).status).toBe(200);
    expect(code(await admin.resolve(dispute.id, "REFUNDED"))).toEqual([400, "WRONG_OUTCOME"]);
    const [first, second] = await Promise.all([admin.resolve(dispute.id, "NOT_PAID"), admin.resolve(dispute.id, "NOT_PAID")]);
    expect([first.status, second.status]).toContain(200);
    expect((await admin.resolve(dispute.id, "NOT_PAID")).status).toBe(200);
    expect(code(await admin.resolve(dispute.id, "PAID"))).toEqual([409, "ALREADY_RESOLVED"]);

    expect((await d.cash()).owedToShops).toMatchObject([{ amount: 500 }]);
    expect((await s.money()).totals.owedAfterDelivery).toBe(500);
    expect((await d.pay([id], 500)).status).toBe(200);
    expect((await s.answer(id, true)).status).toBe(200);
    expect((await d.cash()).owedToShops).toEqual([]);
    expect((await onlyPayment(id)).events.map((event) => event.type)).toEqual(["PAID", "SENT_TO_ADMIN", "RESOLVED_NOT_PAID", "PAID", "RECEIVED"]);
  });

  it("couldn't deliver: the shop gives the money back and the driver says yes or no", async () => {
    const { id, d, s, admin } = await paid();
    expect((await s.answer(id, true)).status).toBe(200);
    expect(code(await d.refundAnswer([id], true))).toEqual([409, "NO_REFUND_DUE"]);
    expect((await d.step(id, "pickup")).status).toBe(200);
    const returned = await d.step(id, "could-not-deliver", { reason: "CUSTOMER_REFUSED" });
    expect(returned.body.data).toMatchObject({ status: "RETURNED", goodsPayment: { refund: { status: "DUE", amount: 500, reason: "NOT_DELIVERED" } } });
    expect((await d.step(id, "could-not-deliver", { reason: "CUSTOMER_REFUSED" })).status).toBe(200);
    expect((await d.cash()).refundsDue).toMatchObject([{ amount: 500, status: "DUE", orders: [{ id, status: "DUE" }] }]);
    expect((await s.money())).toMatchObject({ items: [{ todo: "GIVE_BACK" }], totals: { refundsToGive: 500 } });

    // Forgotten for a day.
    await sweepGoodsPayments(new Date(Date.now() + 25 * HOUR));
    expect((await admin.dispute(id)).reason).toBe("REFUND_NOT_GIVEN");
    const given = await Promise.all([s.refundGiven(id), s.refundGiven(id)]);
    expect(given.map((response) => response.status)).toEqual([200, 200]);
    expect(await admin.dispute(id)).toBeUndefined();
    expect((await s.money()).items[0].todo).toBe("WAIT_FOR_DRIVER");

    // "No": NearCart looks at it and sends the shop back to pay.
    const no = await d.refundAnswer([id], false);
    expect(no.body.data.refundsDue).toMatchObject([{ status: "DISPUTED", amount: 500 }]);
    expect((await d.refundAnswer([id], false)).status).toBe(200);
    const dispute = await admin.dispute(id);
    expect(dispute).toMatchObject({ reason: "REFUND_DISPUTED", outcomes: ["REFUNDED", "NOT_REFUNDED"] });
    expect((await admin.resolve(dispute.id, "NOT_REFUNDED")).body.data.refund.status).toBe("DUE");
    expect((await s.refundGiven(id)).status).toBe(200);

    await sweepGoodsPayments(new Date(Date.now() + 25 * HOUR));
    expect((await admin.dispute(id)).reason).toBe("REFUND_NO_ANSWER");
    expect((await d.refundAnswer([id], true)).body.data.refundsDue).toEqual([]);
    expect((await d.refundAnswer([id], true)).status).toBe(200);
    expect(code(await d.refundAnswer([id], false))).toEqual([409, "REFUND_ALREADY_RECEIVED"]);
    expect(await admin.dispute(id)).toBeUndefined();
    expect((await s.money()).items).toEqual([]);

    // The way back is paid, and nothing came in for it.
    const { week } = await d.cash();
    expect(week.deliveryCollected).toBe(0);
    expect(week.earned).toBeCloseTo(Number((await row(id)).driverDeliveryFee), 2);
    expect(week.balance).toBe(week.earned);
  });

  it("cancelled at the counter after the driver paid", async () => {
    const { shop, id, d, s } = await paid();
    const { externalOrderId } = await row(id);
    // The customer can't cancel any more at this point, as before; the shop still can.
    const customer = await request(app)
      .patch(`/api/internal/marketplace/organizations/${shop.organizationId}/sales-orders/by-external/${externalOrderId}/cancel`)
      .set("x-internal-service-token", INTERNAL_TOKEN).send({ reason: "CUSTOMER" });
    expect(customer.status).toBe(409);
    expect((await onlyPayment(id)).refundStatus).toBeNull();
    expect((await s.call("post", `/sales-orders/${id}/cancel`)).status).toBe(200);
    expect(await onlyPayment(id)).toMatchObject({ refundStatus: "DUE", refundReason: "CANCELLED" });
    expect((await d.cash()).refundsDue).toMatchObject([{ amount: 500, orders: [{ id }] }]);
    expect(code(await d.pay([id], 500))[0]).toBe(409);
    expect((await d.step(id, "pickup")).status).not.toBe(200);
    expect((await s.refundGiven(id)).status).toBe(200);
    expect((await d.refundAnswer([id], true)).body.data.refundsDue).toEqual([]);
  });

  it("paying at the very moment the order goes away never loses the money", async () => {
    for (const leave of ["cancel", "decline", "replace"] as const) {
      const { driver, id, d, s } = await offered();
      const { assignedAt } = await row(id);
      const goAway = () =>
        leave === "decline"
          ? d.step(id, "decline")
          : leave === "cancel"
            ? s.call("post", `/sales-orders/${id}/cancel`)
            : s.call("post", `/sales-orders/${id}/replace-driver`, { expectedDriverId: driver.driverId, expectedAssignedAt: assignedAt!.toISOString() });
      const [pay, left] = await Promise.all([d.pay([id], 500), goAway()]);
      expect(left.status).toBe(200);
      const all = await payments(id);
      if (pay.status === 200) expect(all).toMatchObject([{ status: "PAID", refundStatus: "DUE" }]);
      else expect([pay.status, all]).toEqual([expect.any(Number), []]);
      expect([200, 404, 409]).toContain(pay.status);
    }
  });

  it("a cancelled order the shop says was never paid goes to NearCart", async () => {
    const { id, d, s, admin } = await paid();
    expect((await s.answer(id, false)).status).toBe(200);
    expect((await s.call("post", `/sales-orders/${id}/cancel`)).status).toBe(200);
    const dispute = await admin.dispute(id);
    expect(dispute).toMatchObject({ reason: "NOT_RECEIVED", refund: { status: "DISPUTED" }, outcomes: ["PAID", "NOT_PAID", "REFUNDED", "NOT_REFUNDED"] });
    expect((await d.cash()).refundsDue).toMatchObject([{ status: "DISPUTED" }]);
    expect((await admin.resolve(dispute.id, "NOT_PAID")).body.data).toMatchObject({ status: "NOT_RECEIVED", refund: null });
    expect(await d.cash()).toMatchObject({ refundsDue: [], owedToShops: [] });
    expect((await s.money()).items).toEqual([]);

    const second = await paid();
    await second.s.answer(second.id, false);
    await second.s.call("post", `/sales-orders/${second.id}/cancel`);
    const other = await second.admin.dispute(second.id);
    expect((await second.admin.resolve(other.id, "PAID")).body.data).toMatchObject({ status: "RECEIVED", refund: { status: "DUE" } });
    expect((await second.s.money()).totals.refundsToGive).toBe(500);
  });

  it("the driver gives a paid order up: refund for them, the next driver pays too", async () => {
    const { shop, id, d, s } = await paid();
    expect((await s.answer(id, true)).status).toBe(200);
    expect((await d.step(id, "decline")).status).toBe(200);
    expect(await onlyPayment(id)).toMatchObject({ refundStatus: "DUE", refundReason: "DRIVER_CHANGED" });

    const next = asDriver(await newDriver(shop));
    await runDispatch("test", { orderIds: [id] });
    expect((await next.orders())[0]).toMatchObject({ id, cashNeeded: 500, goodsPayment: { status: "DUE", refund: null } });
    await next.accept(id);
    expect(code(await next.step(id, "pickup"))).toEqual([409, "GOODS_PAYMENT_REQUIRED"]);
    expect((await next.pay([id], 500)).status).toBe(200);
    // The answer is about the driver at the counter, the refund about the one who left.
    expect((await s.answer(id, true)).body.data.goodsPayment).toMatchObject({ status: "RECEIVED", refund: null });
    expect((await next.step(id, "pickup")).status).toBe(200);
    expect((await s.refundGiven(id)).status).toBe(200);
    const [first, second] = await payments(id);
    expect([first!.refundStatus, second!.refundStatus]).toEqual(["GIVEN", null]);
    expect((await next.cash()).refundsDue).toEqual([]);
    expect((await d.refundAnswer([id], true)).status).toBe(200);
    expect((await next.step(id, "deliver")).status).toBe(200);
  });

  it("the shop sends another driver after the first one paid; its own driver pays unless switched off", async () => {
    const { shop, driver, id, d, s } = await paid();
    const own = await newDriver(shop);
    await prisma.driver.update({ where: { id: own.driverId }, data: { shopBranchId: shop.branchId } });
    const replace = async (from: string, to: string) =>
      s.call("post", `/sales-orders/${id}/replace-driver`, {
        expectedDriverId: from, expectedAssignedAt: (await row(id)).assignedAt!.toISOString(), dispatchMode: "OWN_DRIVER", driverId: to,
      });
    expect((await replace(driver.driverId, own.driverId)).status).toBe(200);
    expect(await row(id)).toMatchObject({ assignedDriverId: own.driverId, goodsPaymentMode: "AT_PICKUP" });
    expect((await d.cash()).refundsDue).toMatchObject([{ amount: 500, status: "DUE" }]);
    const o = asDriver(own);
    await o.accept(id);
    expect(code(await o.step(id, "pickup"))).toEqual([409, "GOODS_PAYMENT_REQUIRED"]);
    expect((await o.pay([id], 500)).status).toBe(200);

    // Two drivers want their money back now, so the shop has to say whose.
    const branch = await s.call("patch", `/branches/${shop.branchId}`, { ownDriverPaysAtPickup: false });
    expect(branch.body.data.ownDriverPaysAtPickup).toBe(false);
    const third = await newDriver(shop);
    await prisma.driver.update({ where: { id: third.driverId }, data: { shopBranchId: shop.branchId } });
    expect((await replace(own.driverId, third.driverId)).status).toBe(200);
    expect(code(await s.refundGiven(id))).toEqual([409, "CHOOSE_PAYMENT"]);
    for (const payment of await payments(id)) expect((await s.refundGiven(id, payment.id)).status).toBe(200);
    expect((await o.refundAnswer([id], true)).body.data.refundsDue).toEqual([]);
    expect((await d.cash()).refundsDue).toMatchObject([{ status: "GIVEN" }]);

    // Its own driver without the step.
    const t = asDriver(third);
    expect((await t.orders())[0]).toMatchObject({ cashNeeded: 0, goodsPayment: { mode: "NONE", amount: 0, status: null } });
    await t.accept(id);
    expect(code(await t.pay([id], 500))).toEqual([409, "NOTHING_TO_PAY"]);
    expect((await t.step(id, "pickup")).status).toBe(200);
  });

  it("the photo step fails after paying: still ready, still paid", async () => {
    env.DRIVER_PHOTOS_REQUIRED = true;
    const { id, d, driver, s } = await paid();
    const photo = await sharp({ create: { width: 24, height: 24, channels: 3, background: "white" } }).jpeg().toBuffer();
    const pickup = () =>
      request(app).post(`/api/driver/orders/${id}/pickup`).set("Authorization", `Bearer ${driver.token}`).attach("photo", photo, { filename: "p.jpg", contentType: "image/jpeg" });
    expect((await d.step(id, "pickup")).status).toBe(400);
    cloud.upload.mockRejectedValueOnce(new Error("no network"));
    expect((await pickup()).status).toBeGreaterThanOrEqual(400);
    expect((await row(id)).status).toBe("READY");
    expect((await d.orders())[0].goodsPayment.status).toBe("PAID");

    // "Not received" lands while the photo uploads: the driver stays, and the photo is removed.
    cloud.upload.mockImplementationOnce(async () => {
      expect((await s.answer(id, false)).status).toBe(200);
      return { url: "https://photos.test/orphan.jpg" };
    });
    expect(code(await pickup())).toEqual([409, "GOODS_PAYMENT_NOT_RECEIVED"]);
    expect(cloud.remove).toHaveBeenCalledWith("https://photos.test/orphan.jpg");
    expect(await row(id)).toMatchObject({ status: "READY", pickedUpAt: null, pickupPhotoUrl: null });
    expect((await d.pay([id], 500)).status).toBe(200);
    expect((await pickup()).status).toBe(200);
    expect((await payments(id))).toHaveLength(1);
  });

  it("a driver who paid is never timed out, and a suspended one gets the money back", async () => {
    const { shop, driver, id, d } = await paid();
    // Three hours pass at the counter.
    const past = new Date(Date.now() - 3 * HOUR);
    await prisma.goodsPayment.updateMany({ where: { salesOrderId: id }, data: { assignmentKey: driverAssignmentKey(past) } });
    await prisma.salesOrder.update({ where: { id }, data: { assignedAt: past } });
    expect((await d.orders())[0].goodsPayment.status).toBe("PAID");
    await sweepStaleDriverAssignments();
    await expireUnacceptedOffers();
    expect((await row(id)).assignedDriverId).toBe(driver.driverId);
    // The same order without the payment is taken away.
    await prisma.goodsPayment.updateMany({ where: { salesOrderId: id }, data: { refundStatus: "RECEIVED" } });
    await sweepStaleDriverAssignments();
    expect((await row(id)).assignedDriverId).toBeNull();

    const second = await paid();
    const suspend = await request(app).patch(`/api/platform/drivers/${second.driver.driverId}/suspend`).set("Authorization", `Bearer ${shop.token}`).send({});
    expect(suspend.status).toBe(200);
    expect((await row(second.id)).assignedDriverId).toBeNull();
    expect(await onlyPayment(second.id)).toMatchObject({ refundStatus: "DUE", refundReason: "DRIVER_CHANGED" });
  });

  it("the shop hands the order over itself after the driver paid", async () => {
    const { id, d, s } = await paid();
    expect((await s.call("post", `/sales-orders/${id}/deliver`)).status).toBe(200);
    expect(await onlyPayment(id)).toMatchObject({ refundStatus: "DUE", refundReason: "SHOP_DELIVERED" });
    expect((await row(id)).driverCollectedAmount).toBeNull();
    expect((await d.cash()).refundsDue).toMatchObject([{ amount: 500 }]);
    expect((await d.cash()).week.deliveryCollected).toBe(0);

    // Closing an order the driver already left with is only the driver's tap done by the shop.
    const second = await paid();
    expect((await second.d.step(second.id, "pickup")).status).toBe(200);
    expect((await second.s.call("post", `/sales-orders/${second.id}/deliver`)).status).toBe(200);
    expect((await onlyPayment(second.id)).refundStatus).toBeNull();
    expect(Number((await row(second.id)).driverCollectedAmount)).toBe(530);
    expect((await second.d.cash()).week.deliveryCollected).toBe(FEE);
  });
});

describe("trips", () => {
  it("several shops and several orders per shop: one payment per shop, and one shop cancels", async () => {
    const at = nextArea();
    const [a, b] = [await createShop(at), await createShop(offsetCoords(at, { north: 0.2, east: 0 }))];
    const [customer, groupId] = [phone(), `grp-${uniqueSuffix()}`];
    const basket = { phone: customer, groupId };
    const a1 = await confirmedOrder(a, { ...basket, quantity: 2 });
    const a2 = await confirmedOrder(a, { ...basket, quantity: 3 });
    const b1 = await confirmedOrder(b, { ...basket, quantity: 4 });
    for (const [shop, id] of [[a, a1], [a, a2], [b, b1]] as const) await markSalesOrderReady(shop.token, shop.organizationId, id);
    const driver = await newDriver(a);
    const d = asDriver(driver);
    await vi.waitFor(async () => expect(await d.orders()).toHaveLength(3), 8000);

    const goods = async () => {
      const trip = await d.trip();
      return [trip.cashNeeded, trip.stops.filter((stop: { kind: string }) => stop.kind === "PICKUP").map((stop: { goodsAmount: number }) => stop.goodsAmount).sort()];
    };
    expect((await d.orders()).map((order: { cashNeeded: number }) => order.cashNeeded)).toEqual([450, 450, 450]);
    expect(await goods()).toEqual([450, [200, 250]]);
    // Accepting one stop accepts the trip.
    await d.accept(a1);
    expect(code(await d.pay([a1, b1], 300))).toEqual([400, "DIFFERENT_SHOPS"]);
    expect((await d.pay([a1, a2], 250)).body.data.amount).toBe(250);
    expect(await goods()).toEqual([200, [0, 200]]);
    const together = { paidTogether: { amount: 250, orders: 2 } };
    expect((await asShop(a).order(a1)).goodsPayment).toMatchObject({ amount: 100, status: "PAID", ...together });

    // One answer for the whole handover.
    expect((await asShop(a).answer(a2, true)).status).toBe(200);
    expect((await asShop(a).order(a1)).goodsPayment).toMatchObject({ amount: 100, status: "RECEIVED", ...together });

    expect((await d.pay([b1], 200)).status).toBe(200);
    expect((await asShop(b).call("post", `/sales-orders/${b1}/cancel`)).status).toBe(200);
    expect((await payments(b1))[0]).toMatchObject({ refundStatus: "DUE", refundReason: "CANCELLED" });
    expect((await d.orders()).map((order: { id: string }) => order.id).sort()).toEqual([a1, a2].sort());
    expect((await payments(a1))[0]!.refundStatus).toBeNull();
    for (const id of [a1, a2]) expect((await d.step(id, "pickup")).status).toBe(200);
    for (const id of [a1, a2]) expect((await d.step(id, "deliver")).status).toBe(200);
    expect((await d.cash())).toMatchObject({ owedToShops: [], refundsDue: [{ branchId: b.branchId, amount: 200 }], week: { deliveryCollected: 2 * FEE } });
    // Another shop's staff can't see or answer it.
    expect((await asShop(a).answer(b1, true)).status).toBe(404);
  });

  it("paying part of a shop's orders, then the rest", async () => {
    const shop = await createShop(nextArea());
    const basket = { phone: phone(), groupId: `grp-${uniqueSuffix()}` };
    const ids = [await confirmedOrder(shop, { ...basket, quantity: 2 }), await confirmedOrder(shop, { ...basket, quantity: 4 })];
    for (const id of ids) await markSalesOrderReady(shop.token, shop.organizationId, id);
    const d = asDriver(await newDriver(shop));
    await vi.waitFor(async () => expect(await d.orders()).toHaveLength(2), 8000);
    await d.accept(ids[0]!);
    expect((await d.pay([ids[0]!], 100)).status).toBe(200);
    // Both named: only the unpaid one is owed.
    expect(code(await d.pay(ids, 300))).toEqual([409, "GOODS_AMOUNT_CHANGED"]);
    expect((await d.pay(ids, 200)).body.data.orders.map((order: { goodsPayment: { status: string } }) => order.goodsPayment.status)).toEqual(["PAID", "PAID"]);
    // Giving up one paid order leaves the other with the driver.
    expect((await d.step(ids[0]!, "decline")).status).toBe(200);
    expect((await d.orders()).map((order: { id: string }) => order.id)).toEqual([ids[1]]);
    expect([(await payments(ids[0]!))[0]!.refundStatus, (await payments(ids[1]!))[0]!.refundStatus]).toEqual(["DUE", null]);
  });
});

describe("pay after delivery", () => {
  it("not enough cash is not a missed offer; the shop can let the same driver take it and be paid later", async () => {
    const shop = await createShop(nextArea());
    const driver = await newDriver(shop);
    const [d, s] = [asDriver(driver), asShop(shop)];
    const id = await readyOrder(shop);
    expect((await d.step(id, "decline", { reason: "NOT_ENOUGH_CASH" })).status).toBe(200);
    expect(await row(id)).toMatchObject({ assignedDriverId: null, goodsPaymentMode: "AT_PICKUP" });
    await vi.waitFor(async () => {
      const logs = await prisma.notificationLog.findMany({ where: { organizationId: shop.organizationId, type: "GOODS_PAYMENT" } });
      expect(logs.map((log) => (log.data as { type: string }).type)).toEqual(["GOODS_NO_CASH"]);
    }, 3000);
    const audit = await prisma.auditLog.findMany({ where: { entityId: id, action: "ORDER_DRIVER_DECLINE" } });
    expect(audit.map((entry) => (entry.meta as { reason: string }).reason)).toEqual(["NOT_ENOUGH_CASH"]);
    expect((await prisma.driver.findUniqueOrThrow({ where: { id: driver.driverId } })).isAvailableForAssignment).toBe(true);

    expect((await s.order(id)).goodsPayment).toMatchObject({ mode: "AT_PICKUP", status: "DUE" });
    const allowed = await s.allowLater(id);
    expect(allowed.status).toBe(200);
    expect(await row(id)).toMatchObject({ assignedDriverId: driver.driverId, goodsPaymentMode: "AFTER_DELIVERY" });
    expect((await s.allowLater(id)).status).toBe(200);
    expect((await d.orders())[0]).toMatchObject({ cashNeeded: 0, goodsPayment: { mode: "AFTER_DELIVERY", amount: 500, status: "DUE" } });
    await d.accept(id);
    expect(code(await d.pay([id], 500))).toEqual([409, "NOTHING_TO_PAY"]);
    expect((await d.step(id, "pickup")).status).toBe(200);
    expect(await payments(id)).toEqual([]);
    expect((await d.step(id, "deliver")).status).toBe(200);
    expect((await d.cash())).toMatchObject({ owedToShops: [{ branchId: shop.branchId, amount: 500, orders: [{ id, amount: 500, status: "DUE" }] }], week: { deliveryCollected: FEE } });
    expect((await s.money())).toMatchObject({ items: [{ todo: "WAIT_FOR_DRIVER", mode: "AFTER_DELIVERY" }], totals: { owedAfterDelivery: 500 } });
    expect(code(await s.answer(id, false))).toEqual([409, "GOODS_NOT_PAID"]);
    expect((await d.pay([id], 500, "UPI")).status).toBe(200);
    expect((await s.money()).totals).toMatchObject({ owedAfterDelivery: 0, waitingForAnswer: 500 });
    expect((await s.answer(id, true)).status).toBe(200);
    expect((await d.cash()).owedToShops).toEqual([]);
  });

  it("while the driver is at the counter; it survives a driver change, a return owes nothing, and the shop can clear the debt", async () => {
    const { shop, id, d, s } = await offered();
    expect((await s.allowLater(id)).body.data.goodsPayment.mode).toBe("AFTER_DELIVERY");
    expect((await d.step(id, "decline")).status).toBe(200);
    const next = asDriver(await newDriver(shop));
    await runDispatch("test", { orderIds: [id] });
    expect((await next.orders())[0].goodsPayment.mode).toBe("AFTER_DELIVERY");
    expect((await next.step(id, "pickup")).status).toBe(200);
    expect((await next.step(id, "could-not-deliver", { reason: "OTHER" })).body.data.goodsPayment).toBeNull();
    expect(await payments(id)).toEqual([]);

    const second = await offered();
    await second.s.allowLater(second.id);
    await second.d.step(second.id, "pickup");
    expect((await second.d.step(second.id, "deliver")).status).toBe(200);
    expect((await second.s.answer(second.id, true)).body.data.goodsPayment.status).toBe("RECEIVED");
    expect((await second.d.cash()).owedToShops).toEqual([]);

    const third = await paid();
    expect(code(await third.s.allowLater(third.id))).toEqual([409, "GOODS_ALREADY_PAID"]);
    // "Not received, but take it": the same debt after the delivery, not a second one.
    expect((await third.s.answer(third.id, false)).status).toBe(200);
    expect((await third.s.allowLater(third.id)).status).toBe(200);
    expect((await third.d.step(third.id, "pickup")).status).toBe(200);
    expect((await third.d.step(third.id, "deliver")).status).toBe(200);
    expect(await onlyPayment(third.id)).toMatchObject({ status: "DUE", refundStatus: null });
    expect((await third.d.cash()).owedToShops).toMatchObject([{ amount: 500 }]);
  });
});

describe("what the driver pays", () => {
  const goodsOf = async (id: string, driver: ReturnType<typeof asDriver>) =>
    (await driver.orders()).find((order: { id: string }) => order.id === id).goodsPayment;

  it("nothing when the customer's money never goes through the driver", async () => {
    for (const options of [{ method: "ONLINE", status: "PAID" }, { method: "PAY_ON_PICKUP" }] as const) {
      const { id, d, s } = await offered(options);
      expect(await goodsOf(id, d)).toMatchObject({ mode: "NONE", amount: 0, status: null });
      expect(code(await s.allowLater(id))).toEqual([409, "NOTHING_TO_PAY"]);
      expect((await d.step(id, "pickup")).status).toBe(200);
      expect((await d.step(id, "deliver")).status).toBe(200);
      const { week } = await d.cash();
      expect(week.deliveryCollected).toBe(0);
      expect(week.balance).toBe(week.earned);
    }
    // Not confirmed by NearCart: still collected at the door, so still paid at the shop.
    const unpaid = await offered({ method: "ONLINE", status: "PENDING" });
    expect(await goodsOf(unpaid.id, unpaid.d)).toMatchObject({ mode: "AT_PICKUP", amount: 500 });
  });

  it("the shop's goods in every kind of order: coupon, partial, added items, photo items, counter sale with tax", async () => {
    const shop = await createShop(nextArea());
    const s = asShop(shop);
    const bridge = (externalOrderId: string, path: string, body: object) =>
      request(app)
        .post(`/api/internal/marketplace/organizations/${shop.organizationId}/sales-orders/by-external/${externalOrderId}/${path}`)
        .set("x-internal-service-token", INTERNAL_TOKEN).send(body);
    const goodsPaid = async (id: string) => {
      const driver = await newDriver(shop);
      await markSalesOrderReady(shop.token, shop.organizationId, id);
      const d = asDriver(driver);
      const { amount } = await goodsOf(id, d);
      await d.accept(id);
      expect((await d.pay([id], amount)).status).toBe(200);
      expect((await d.step(id, "pickup")).status).toBe(200);
      const delivered = await d.step(id, "deliver");
      expect(delivered.status).toBe(200);
      const { week } = await d.cash();
      await setDriverAvailability(driver.token, false);
      return [amount, week.deliveryCollected];
    };

    // A 100 coupon: the shop still gets 500, the driver collects 430, and NearCart owes the 70 in the week.
    expect(await goodsPaid(await confirmedOrder(shop, { payable: 430 }))).toEqual([500, -70]);

    const partial = await pushOrder(shop);
    const [item] = await prisma.salesOrderItem.findMany({ where: { salesOrderId: partial.id } });
    expect((await s.call("post", `/sales-orders/${partial.id}/propose-partial`, { items: [{ salesOrderItemId: item!.id, availableQuantity: 4 }] })).status).toBe(200);
    expect((await bridge(partial.externalOrderId, "partial-response", { accepted: true })).status).toBe(200);
    await confirmSalesOrder(shop.token, shop.organizationId, partial.id);
    expect(await goodsPaid(partial.id)).toEqual([200, FEE]);

    const added = await pushOrder(shop);
    await bridge(added.externalOrderId, "add-items", { action: "start" });
    const line = { itemId: `item-${uniqueSuffix()}`, inventoryProductId: shop.productId, inventoryVariantId: null, quantity: 2, unitPrice: PRICE };
    expect((await bridge(added.externalOrderId, "add-items", { action: "add", requestId: `req-${uniqueSuffix()}`, lines: [line] })).status).toBe(200);
    await confirmSalesOrder(shop.token, shop.organizationId, added.id);
    expect(await goodsPaid(added.id)).toEqual([600, FEE]);

    const photo = await pushOrder(shop, { extra: { photoItems: [{ lineId: "ph1", quantity: 2, photos: ["https://photos.test/1.jpg"] }] } });
    expect((await s.call("post", `/sales-orders/${photo.id}/photo-items/price`, { lines: [{ lineId: "ph1", unitPrice: 45 }] })).status).toBe(200);
    expect((await bridge(photo.externalOrderId, "photo-items/respond", { acceptedLineIds: ["ph1"] })).status).toBe(200);
    await confirmSalesOrder(shop.token, shop.organizationId, photo.id);
    expect(await goodsPaid(photo.id)).toEqual([590, FEE]);

    // 3 x 33.33 - 0.5 + 5% tax = fractions of a paisa.
    const counter = await s.call("post", "/sales-orders", {
      branchId: shop.branchId,
      items: [{ productId: shop.productId, variantId: shop.variantId, quantity: 3, unitPrice: 33.33, discountAmount: 0.5, taxRate: 5 }],
    });
    expect(counter.status).toBe(201);
    await confirmSalesOrder(shop.token, shop.organizationId, counter.body.data.id);
    const total = Number((await row(counter.body.data.id)).total);
    const [amount] = await goodsPaid(counter.body.data.id);
    expect(amount).toBe(Math.round(total * 100) / 100);
  });

  it("an amount that changed between offer and payment is refused with the new one", async () => {
    const { id, d } = await offered();
    await prisma.salesOrder.update({ where: { id }, data: { total: 450 } });
    const old = await d.pay([id], 500);
    expect(code(old)).toEqual([409, "GOODS_AMOUNT_CHANGED"]);
    expect(old.body.errors.amount).toBe(450);
    expect((await d.pay([id], 450)).status).toBe(200);
  });
});

describe("weeks", () => {
  it("run Monday to Sunday in India, are settled once, and never while running", async () => {
    // Sunday 23:59 and Monday 00:01 IST.
    expect(weekStartOf(new Date("2026-12-20T18:29:00Z"))).toBe("2026-12-14");
    expect(weekStartOf(new Date("2026-12-20T18:31:00Z"))).toBe("2026-12-21");

    const { shop, driver, id, d, admin } = await paid();
    await d.step(id, "pickup");
    await d.step(id, "deliver");
    const thisWeek = weekStartOf(new Date());
    const monday = Date.parse(`${thisWeek}T00:00:00Z`) - 5.5 * HOUR;
    const lastWeek = weekStartOf(new Date(monday - 1));
    expect(code(await admin.call("post", "/weeks/settle", { driverId: driver.driverId, weekStart: thisWeek }))).toEqual([409, "WEEK_NOT_OVER"]);
    expect((await admin.call("post", "/weeks/settle", { driverId: driver.driverId, weekStart: lastWeek })).status).toBe(404);

    await prisma.salesOrder.update({ where: { id }, data: { deliveredAt: new Date(monday - 60_000), driverDeliveryFee: 45.5 } });
    const cash = await d.cash();
    expect(cash.week).toMatchObject({ start: thisWeek, earned: 0, balance: 0 });
    expect(cash.previousWeeks).toEqual([{ start: lastWeek, end: expect.any(String), deliveryCollected: 30, earned: 45.5, balance: 15.5, settledAt: null }]);

    const list = await admin.call("get", `/weeks?start=${cash.previousWeeks[0].end}`);
    expect(list.body.data.start).toBe(lastWeek);
    expect(list.body.data.items.find((item: { driver: { id: string } }) => item.driver.id === driver.driverId)).toMatchObject({ balance: 15.5, settledAt: null });
    const settle = () => admin.call("post", "/weeks/settle", { driverId: driver.driverId, weekStart: lastWeek, note: "UPI" });
    const [one, two] = await Promise.all([settle(), settle()]);
    expect([one.status, two.status, (await settle()).status]).toEqual([200, 200, 200]);
    expect(await prisma.driverWeekSettlement.count({ where: { driverId: driver.driverId } })).toBe(1);
    expect((await d.cash()).previousWeeks[0].settledAt).not.toBeNull();

    const manager = await addMember(shop, "MANAGER");
    for (const path of ["/weeks", "/disputes"]) expect((await asAdmin(manager.token).call("get", path)).status).toBe(403);
    expect((await asAdmin(driver.token).call("get", "/weeks")).status).toBe(401);
  });
});

describe("who may do what, and who is told", () => {
  it("staff answer, managers handle refunds, other branches see nothing, and both sides get a push", async () => {
    const sent: Array<{ to: string; title: string; data?: Record<string, string> }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const messages = JSON.parse(String(init?.body ?? "[]")) as typeof sent;
      sent.push(...messages);
      return new Response(JSON.stringify({ data: messages.map(() => ({ status: "ok" })) }), { status: 200 });
    });
    const { shop, driver, id, d } = await offered();
    const staff = await addMember(shop, "STAFF");
    const manager = await addMember(shop, "MANAGER");
    const elsewhere = await addMember(shop, "STAFF", { scope: "SELECTED", branchIds: ["another-branch"] });
    const driverToken = `ExponentPushToken[driver-${uniqueSuffix()}]`;
    await prisma.deviceToken.create({ data: { ownerType: "DRIVER", ownerId: driver.driverId, expoPushToken: driverToken } });
    const pushed = (to: string, type: string) => vi.waitFor(() => {
      const push = sent.find((message) => message.to === to && message.data?.type === type);
      expect(push).toBeDefined();
      return push!;
    }, 3000);

    expect((await d.pay([id], 500)).status).toBe(200);
    const asked = await pushed(staff.pushToken, "GOODS_PAID");
    expect(asked.title).toMatch(/^Did you get ₹500 from Test Driver/);
    expect(asked.data).toMatchObject({ salesOrderId: id, paymentId: expect.any(String) });
    expect(sent.some((message) => message.to === elsewhere.pushToken)).toBe(false);

    expect((await asShop(shop, elsewhere.token).answer(id, true)).status).toBe(403);
    expect((await asShop(shop, elsewhere.token).money()).items).toEqual([]);
    expect((await asShop(shop, staff.token).answer(id, true)).status).toBe(200);
    const answered = await pushed(driverToken, "GOODS_RECEIVED");
    expect(answered.data).toMatchObject({ orderId: id });
    // The driver app reads this key as "new delivery".
    expect(answered.data).not.toHaveProperty("salesOrderId");

    expect((await asShop(shop, staff.token).allowLater(id)).status).toBe(403);
    await d.step(id, "pickup");
    await d.step(id, "could-not-deliver", { reason: "OTHER" });
    await pushed(manager.pushToken, "GOODS_REFUND_DUE");
    expect((await asShop(shop, staff.token).refundGiven(id)).status).toBe(403);
    expect((await asShop(shop, manager.token).refundGiven(id)).status).toBe(200);
    await pushed(driverToken, "GOODS_REFUND_GIVEN");
    await d.refundAnswer([id], false);
    await pushed(manager.pushToken, "GOODS_REFUND_DISPUTED");
  });

  it("the customer's side sees no difference", async () => {
    const { shop, id, d } = await paid();
    const { externalOrderId } = await row(id);
    const seen = await request(app).get(`/api/internal/marketplace/sales-orders/by-external/${externalOrderId}`).set("x-internal-service-token", INTERNAL_TOKEN);
    expect(seen.status).toBe(200);
    expect(JSON.stringify(seen.body)).not.toMatch(/goodsPayment|driverCollected|cashNeeded/i);
    vi.mocked(notifyOrderEvent).mockClear();
    await asShop(shop).answer(id, true);
    expect(notifyOrderEvent).not.toHaveBeenCalled();
    await d.step(id, "pickup");
    expect(vi.mocked(notifyOrderEvent).mock.calls.map(([event]) => Object.keys(event).sort())).toEqual([["eventType", "externalOrderId", "status"]]);
  });
});

describe("the switch", () => {
  it("off: same pickup as before, and only empty new fields in the answers", async () => {
    env.DRIVER_GOODS_PAYMENT_ENABLED = false;
    const { id, d, s } = await offered();
    expect((await row(id)).goodsPaymentMode).toBeNull();
    const [order] = await d.orders();
    expect(order).toMatchObject({ goodsPayment: null, cashNeeded: 0 });
    expect(await d.trip()).toMatchObject({ cashNeeded: 0, stops: [{ goodsAmount: 0 }, { goodsAmount: 0 }] });
    expect((await s.order(id)).goodsPayment).toBeNull();
    expect((await s.call("get", "/sales-orders")).body.data.items[0].goodsPayment).toBeNull();
    for (const answer of [await d.orders(), await d.trip(), await s.order(id), (await s.call("get", "/sales-orders")).body]) {
      expect(JSON.stringify(answer)).not.toMatch(/goodsPaymentMode|goodsPayments|driverCollectedAmount/);
    }
    expect(code(await d.pay([id], 500))).toEqual([409, "NOTHING_TO_PAY"]);
    expect(code(await s.allowLater(id))).toEqual([409, "NOTHING_TO_PAY"]);
    expect((await d.step(id, "pickup")).status).toBe(200);
    expect((await d.step(id, "deliver")).status).toBe(200);
    expect(await payments(id)).toEqual([]);
    expect((await row(id)).driverCollectedAmount).toBeNull();
    expect(await d.cash()).toMatchObject({ owedToShops: [], refundsDue: [], week: { deliveryCollected: 0, earned: 0, balance: 0 }, previousWeeks: [] });

    // A decline is an ordinary decline.
    const second = await offered();
    expect((await second.d.step(second.id, "decline", { reason: "NOT_ENOUGH_CASH" })).status).toBe(200);
    expect(await prisma.notificationLog.count({ where: { organizationId: second.shop.organizationId, type: "GOODS_PAYMENT" } })).toBe(0);
  });

  it("turned on while an order already has its driver: that order stays as it was", async () => {
    env.DRIVER_GOODS_PAYMENT_ENABLED = false;
    const { shop, id, d, s } = await offered();
    env.DRIVER_GOODS_PAYMENT_ENABLED = true;
    expect((await d.orders())[0]).toMatchObject({ goodsPayment: null, cashNeeded: 0 });
    expect(code(await d.pay([id], 500))).toEqual([409, "NOTHING_TO_PAY"]);
    expect(code(await s.allowLater(id))).toEqual([409, "NOTHING_TO_PAY"]);
    // Given up and offered again: the new assignment is in the new flow.
    expect((await d.step(id, "decline")).status).toBe(200);
    const next = asDriver(await newDriver(shop));
    await runDispatch("test", { orderIds: [id] });
    expect((await next.orders())[0]).toMatchObject({ cashNeeded: 500 });

    env.DRIVER_GOODS_PAYMENT_ENABLED = false;
    const old = await offered();
    env.DRIVER_GOODS_PAYMENT_ENABLED = true;
    expect((await old.d.step(old.id, "pickup")).status).toBe(200);
    expect((await old.d.step(old.id, "deliver")).status).toBe(200);
    expect((await old.d.cash()).week).toMatchObject({ deliveryCollected: 0, earned: 0 });
  });

  it("turned off in the middle: nobody is stuck, and money that moved can still be sorted out", async () => {
    const unpaid = await offered();
    const both = await paid();
    env.DRIVER_GOODS_PAYMENT_ENABLED = false;
    expect((await unpaid.d.orders())[0]).toMatchObject({ goodsPayment: null, cashNeeded: 0 });
    expect((await unpaid.d.step(unpaid.id, "pickup")).status).toBe(200);
    expect((await row(unpaid.id)).goodsPaymentMode).toBeNull();
    expect((await unpaid.d.step(unpaid.id, "deliver")).status).toBe(200);
    expect((await unpaid.d.cash()).week.earned).toBe(0);

    expect((await both.s.answer(both.id, true)).status).toBe(200);
    expect((await both.d.step(both.id, "pickup")).status).toBe(200);
    expect((await both.d.step(both.id, "could-not-deliver", { reason: "OTHER" })).status).toBe(200);
    expect((await both.s.refundGiven(both.id)).status).toBe(200);
    expect((await both.d.refundAnswer([both.id], true)).status).toBe(200);
  });
});
