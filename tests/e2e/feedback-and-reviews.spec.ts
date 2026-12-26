/** The customer's stars for the driver, "don't send this driver again", and the shop's answers to reviews. */
import { createHash } from "node:crypto";

import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/services/push-notification.service", async (original) => ({
  ...(await original<typeof import("../../src/services/push-notification.service")>()),
  sendPushToOrgStaff: vi.fn(async () => undefined),
}));

import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/config/prisma";
import { sendPushToOrgStaff } from "../../src/services/push-notification.service";
import { getSuperAdminToken } from "../helpers/auth";
import { addMember, areaMaker, asDriver, asShop, createShop, INTERNAL_TOKEN, newDriver, readyOrder, row, type Shop } from "../helpers/goods-payment";
import { uniqueSuffix } from "../helpers/ids";

const nextArea = areaMaker({ lat: 12.9141, lng: 74.856 });
const accountKey = () => createHash("sha256").update(uniqueSuffix()).digest("hex");
const orderOf = (shop: Shop, key: string) =>
  readyOrder(shop, { extra: { customer: { name: "Goods Customer", phone: "9876501299", addressLine: "1 Goods Road", latitude: shop.at.lat + 0.018, longitude: shop.at.lng, key } } });
const deliver = (id: string) => prisma.salesOrder.update({ where: { id }, data: { status: "DELIVERED", deliveredAt: new Date() } });
const feedback = async (shop: Shop, id: string, body: object) =>
  request(app)
    .post(`/api/internal/marketplace/organizations/${shop.organizationId}/sales-orders/by-external/${(await row(id)).externalOrderId}/feedback`)
    .set("x-internal-service-token", INTERNAL_TOKEN)
    .send(body);

afterEach(() => { vi.mocked(sendPushToOrgStaff).mockClear(); });

describe("stars for the driver", () => {
  it("shows them to NearCart and the shop, and to the driver once enough customers rated", async () => {
    const shop = await createShop(nextArea());
    const driver = await newDriver(shop);
    const own = async () => (await asDriver(driver).call("get", "/performance/summary?range=all")).body.data.rating;
    expect(await own()).toEqual({ count: 0, average: null, shownFrom: 5 });

    for (const [index, driverRating] of [5, 4, 5, 3, 5].entries()) {
      const id = await orderOf(shop, accountKey());
      if (index === 0) expect((await feedback(shop, id, { customerKey: accountKey(), driverRating })).status).toBe(409);
      await deliver(id);
      expect((await feedback(shop, id, { customerKey: accountKey(), driverRating })).status).toBe(200);
      if (index === 0) expect(await own()).toEqual({ count: 1, average: null, shownFrom: 5 });
    }
    expect(await own()).toEqual({ count: 5, average: 4.4, shownFrom: 5 });
  });

  it("refuses six stars and another shop's order", async () => {
    const [shop, other] = [await createShop(nextArea()), await createShop(nextArea())];
    await newDriver(shop);
    const id = await orderOf(shop, accountKey());
    await deliver(id);
    expect((await feedback(shop, id, { customerKey: accountKey(), driverRating: 6 })).status).toBe(400);
    expect((await feedback(other, id, { customerKey: accountKey(), driverRating: 1 })).status).toBe(404);
  });
});

describe("don't send this driver again", () => {
  it("keeps that driver away from this customer only, also when the shop asks again, until taken back", async () => {
    const shop = await createShop(nextArea());
    const driver = await newDriver(shop);
    const [key, someoneElse] = [accountKey(), accountKey()];
    const first = await orderOf(shop, key);
    expect((await row(first)).assignedDriverId).toBe(driver.driverId);
    await deliver(first);
    expect((await feedback(shop, first, { customerKey: key, driverRating: 1, avoidDriver: true })).status).toBe(200);

    const second = await orderOf(shop, key);
    expect((await row(second)).assignedDriverId).toBeNull();
    expect((await asShop(shop).order(second)).unwantedDriverIds).toEqual([driver.driverId]);
    await asShop(shop).call("post", `/sales-orders/${second}/dispatch`, { dispatchMode: "NEARCART" });
    expect((await row(second)).assignedDriverId).toBeNull();

    // Somebody else's order goes to the same driver as always.
    const third = await orderOf(shop, someoneElse);
    expect((await row(third)).assignedDriverId).toBe(driver.driverId);
    await deliver(third);

    expect((await feedback(shop, first, { customerKey: key, avoidDriver: false })).status).toBe(200);
    expect((await row(first)).driverRating).toBe(1);
    await asShop(shop).call("post", `/sales-orders/${second}/dispatch`, { dispatchMode: "NEARCART" });
    expect((await row(second)).assignedDriverId).toBe(driver.driverId);
  });
});

describe("reviews of the shop", () => {
  const realUrl = env.NEARCART_SERVICE_URL;
  let asked: Array<{ url: URL; method: string; body: unknown }> = [];
  let answer: { status: number; body: unknown };

  beforeEach(() => {
    asked = [];
    env.NEARCART_SERVICE_URL = "http://nearcart.test";
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const target = new URL(String(url));
      if (target.host !== "nearcart.test") return realFetch(url, init);
      // A new shop also sends its listing in the background.
      if (target.pathname.includes("review")) asked.push({ url: target, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
      return new Response(JSON.stringify(answer.body), { status: answer.status });
    });
  });
  afterEach(() => { env.NEARCART_SERVICE_URL = realUrl; vi.restoreAllMocks(); });

  it("tells the shop about a new review", async () => {
    const shop = await createShop(nextArea());
    await newDriver(shop);
    const id = await orderOf(shop, accountKey());
    await deliver(id);
    vi.mocked(sendPushToOrgStaff).mockClear();
    await feedback(shop, id, { customerKey: accountKey(), shopReview: { rating: 2, comment: "Milk was sour" } });
    expect(sendPushToOrgStaff).toHaveBeenCalledWith(
      shop.organizationId,
      expect.objectContaining({ title: "New review: 2 of 5 stars", body: '"Milk was sour"', data: { type: "NEW_REVIEW" } }),
      expect.objectContaining({ branchId: shop.branchId }),
    );
  });

  it("lists them for the staff's own branches and lets a manager answer", async () => {
    const shop = await createShop(nextArea());
    const call = (token: string, method: "get" | "put", path: string, body?: object) =>
      request(app)[method](`/api/reviews${path}`).set("Authorization", `Bearer ${token}`).set("x-organization-id", shop.organizationId).send(body);

    answer = { status: 200, body: { items: [{ id: "r1", rating: 2 }], meta: { toAnswer: 1 } } };
    const list = await call(shop.token, "get", "?toAnswer=true");
    expect(list.body.data.items).toHaveLength(1);
    expect(asked[0]!.url.pathname).toBe("/api/internal/shops/reviews");
    expect(Object.fromEntries(asked[0]!.url.searchParams)).toEqual({ organizationId: shop.organizationId, page: "1", toAnswer: "true" });

    const { token: staff } = await addMember(shop, "STAFF", { scope: "SELECTED", branchIds: [shop.branchId] });
    await call(staff, "get", "");
    expect(asked[1]!.url.searchParams.get("branchIds")).toBe(shop.branchId);
    expect((await call(staff, "put", "/r1/reply", { text: "Sorry" })).status).toBe(403);

    answer = { status: 200, body: { item: { id: "r1", reply: "Sorry, we changed it" } } };
    expect((await call(shop.token, "put", "/r1/reply", { text: " Sorry, we changed it " })).body.data.reply).toBe("Sorry, we changed it");
    expect(asked[2]).toMatchObject({ method: "PUT", body: { organizationId: shop.organizationId, text: "Sorry, we changed it" } });

    answer = { status: 404, body: { message: "This review is gone", details: { code: "REVIEW_NOT_FOUND" } } };
    expect((await call(shop.token, "put", "/r1/reply", { text: "Hi" })).body.message).toBe("This review is gone");
    answer = { status: 500, body: {} };
    expect((await call(shop.token, "get", "")).body.message).toBe("Couldn't reach NearCart. Try again.");
  });

  it("lets everyone in the shop report one, and only a NearCart admin decide", async () => {
    const shop = await createShop(nextArea());
    const { token: staff } = await addMember(shop, "STAFF", { scope: "SELECTED", branchIds: [shop.branchId] });
    const call = (token: string, method: "get" | "post", path: string, body?: object) =>
      request(app)[method](`/api${path}`).set("Authorization", `Bearer ${token}`).set("x-organization-id", shop.organizationId).send(body);

    answer = { status: 200, body: { ok: true } };
    expect((await call(staff, "post", "/reviews/r1/report", { reason: "BORING" })).status).toBe(400);
    expect((await call(staff, "post", "/reviews/r1/report", { reason: "RUDE" })).status).toBe(200);
    expect(asked).toMatchObject([
      { method: "POST", url: { pathname: "/api/internal/shops/reviews/r1/report" }, body: { organizationId: shop.organizationId, branchIds: shop.branchId, reason: "RUDE" } },
    ]);

    const { token: manager } = await addMember(shop, "MANAGER");
    expect((await call(manager, "get", "/platform/review-reports")).status).toBe(403);
    expect((await call(manager, "post", "/platform/review-reports/r1", { decision: "REMOVE_WORDS" })).status).toBe(403);
    expect(asked).toHaveLength(1);

    const admin = await getSuperAdminToken();
    answer = { status: 200, body: { items: [{ id: "r1" }] } };
    expect((await call(admin, "get", "/platform/review-reports")).body.data.items).toHaveLength(1);
    expect((await call(admin, "post", "/platform/review-reports/r1", { decision: "DELETE_SHOP" })).status).toBe(400);
    expect((await call(admin, "post", "/platform/review-reports/r1", { decision: "REMOVE_WORDS" })).status).toBe(200);
    expect(asked.at(-1)).toMatchObject({ method: "POST", url: { pathname: "/api/internal/reviews/reported/r1" }, body: { decision: "REMOVE_WORDS" } });
  });
});
