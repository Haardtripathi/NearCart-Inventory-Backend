/** The NearCart Admin app: who may use it, alerts, drivers, shops, people, customers and orders. */
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const outside = vi.hoisted(() => ({
  fcm: vi.fn(async (sent: { tokens: string[] }) => ({ responses: sent.tokens.map((token) => (token.includes("gone") ? { error: { code: "messaging/registration-token-not-registered" } } : {})) })),
  mail: vi.fn(async (_mail: { to: string; subject: string; text: string }) => undefined),
  uploads: 0,
}));
vi.mock("firebase-admin/messaging", () => ({ getMessaging: () => ({ sendEachForMulticast: outside.fcm }) }));
vi.mock("../../src/config/firebase", async (original) => ({ ...(await original<object>()), getFirebaseApp: () => ({}) }));
vi.mock("../../src/utils/mailer", async (original) => ({ ...(await original<object>()), sendMail: outside.mail }));
vi.mock("../../src/services/replicate.service", async (original) => ({ ...(await original<object>()), isReplicateConfigured: () => false }));
vi.mock("../../src/modules/uploads/uploads.service", async (original) => ({
  ...(await original<object>()),
  uploadImageToCloudinary: async () => ({ url: `https://example.com/paper-${++outside.uploads}.jpg` }),
}));

import { adminWeb } from "../../src/adminWeb";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/config/prisma";
import { getSuperAdminToken } from "../helpers/auth";
import { addMember, areaMaker, createShop, INTERNAL_TOKEN, newDriver, phone, readyOrder, row, type Shop } from "../helpers/goods-payment";

type Method = "get" | "post" | "patch";
let token: string;
const admin = (method: Method, where: string, body?: object) => request(app)[method](`/api/admin${where}`).set("Authorization", `Bearer ${token}`).send(body);
const nextArea = areaMaker({ lat: 26.9, lng: 70.9 });

// NearCart, as far as the admin module talks to it.
interface Call { method: string; path: string; body: Record<string, unknown> | undefined }
const nearcart = { calls: [] as Call[], down: false, answer: (_call: Call): unknown => ({}) };
const realFetch = globalThis.fetch;
const url = env.NEARCART_SERVICE_URL;
beforeAll(async () => {
  token = await getSuperAdminToken();
  (env as { NEARCART_SERVICE_URL?: string }).NEARCART_SERVICE_URL = "http://nearcart.test";
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const at = String(input);
    if (at.startsWith("https://exp.host/")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    if (!at.startsWith("http://nearcart.test")) return realFetch(input, init);
    if (nearcart.down) throw new TypeError("fetch failed");
    const call = { method: init?.method ?? "GET", path: at.replace("http://nearcart.test", ""), body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined };
    nearcart.calls.push(call);
    return new Response(JSON.stringify(nearcart.answer(call)), { status: 200, headers: { "Content-Type": "application/json" } });
  });
});
afterAll(() => {
  (env as { NEARCART_SERVICE_URL?: string }).NEARCART_SERVICE_URL = url;
  vi.unstubAllGlobals();
});
beforeEach(() => {
  Object.assign(nearcart, { calls: [], down: false, answer: () => ({}) });
  outside.fcm.mockClear();
  outside.mail.mockClear();
});

async function signUp(vehicleType = "Bike") {
  const [number, email] = [phone(), `new-${randomUUID()}@nearcart-inventory.test`];
  const response = await request(app).post("/api/driver-auth/register").send({ fullName: "Ravi New", phone: number, email, password: "DriverPass123!", vehicleType, vehicleNumber: "GJ01AB1234" });
  expect(response.status).toBe(201);
  return { id: response.body.driver.id as string, email, phone: number, login: () => request(app).post("/api/driver-auth/login").send({ phone: number, password: "DriverPass123!" }) };
}
const sendPhoto = (bearer: string, kind: "vehicle-photo" | "license") =>
  request(app).post(`/api/driver/verification/${kind}`).set("Authorization", `Bearer ${bearer}`)
    .attach("photo", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70]), { filename: "p.jpg", contentType: "image/jpeg" });
const alertsOf = (driverId: string) => prisma.adminAlert.findMany({ where: { data: { path: "$.driverId", equals: driverId } }, orderBy: { createdAt: "asc" } });

describe("who may use it", () => {
  it("is for NearCart's admins only", async () => {
    const shop = await createShop(nextArea());
    const manager = await addMember(shop, "MANAGER");
    for (const where of ["/overview", "/alerts", "/shops", "/drivers", "/customers", "/orders", "/activity"]) {
      expect((await request(app).get(`/api/admin${where}`)).status, where).toBe(401);
      expect((await request(app).get(`/api/admin${where}`).set("Authorization", `Bearer ${(manager as { token: string }).token}`)).status, where).toBe(403);
    }
  });
});

describe("alerts", () => {
  it("are kept, reach the admin's phone, and drop a phone that is gone", async () => {
    const [good, gone] = [`fcm:good-${randomUUID()}`, `fcm:gone-${randomUUID()}`];
    for (const expoPushToken of [good, gone]) {
      expect((await request(app).post("/api/users/device-token").set("Authorization", `Bearer ${token}`).send({ expoPushToken, platform: "android" })).status).toBeLessThan(300);
    }
    const tell = (secret: string) => request(app).post("/api/internal/marketplace/admin-alerts").set("x-internal-service-token", secret).send({ type: "SHOP_WAITING", title: "New shop", body: "Asha Stores waits", data: { shopId: "s1" } });
    expect((await tell("wrong")).status).toBe(403);
    expect((await tell(INTERNAL_TOKEN)).status).toBeLessThan(300);
    await vi.waitFor(() => expect(outside.fcm).toHaveBeenCalled());
    const sent = outside.fcm.mock.calls[0]![0] as unknown as { tokens: string[]; data: Record<string, string>; android: { notification: { channelId: string } } };
    expect(sent.tokens).toContain(good.slice(4));
    expect(sent.android.notification.channelId).toBe("order_alert");
    const { adminAlertId, ...data } = JSON.parse(sent.data.body!) as Record<string, string>;
    expect(data).toMatchObject({ type: "SHOP_WAITING", shopId: "s1" });
    await vi.waitFor(async () => expect(await prisma.deviceToken.count({ where: { expoPushToken: gone } })).toBe(0));

    const { body } = await admin("get", "/alerts?unreadOnly=true&limit=100");
    expect(body.data.items.map((item: { id: string }) => item.id)).toContain(adminAlertId);
    await admin("post", "/alerts/read", { id: adminAlertId });
    expect((await admin("get", "/alerts")).body.data.unread).toBe(body.data.unread - 1);
    await admin("post", "/alerts/read", {});
    expect((await admin("get", "/alerts")).body.data.unread).toBe(0);
    expect((await admin("post", "/alerts/test")).body.data.phones).toBeGreaterThan(0);
    await prisma.deviceToken.deleteMany({ where: { expoPushToken: good } });
  });
});

describe("a driver's sign-up", () => {
  it("gets papers before approval, is asked to fix one, answers, and is approved", async () => {
    const driver = await signUp();
    const waiting = await driver.login();
    expect([waiting.status, waiting.body.waiting]).toEqual([403, { fullName: "Ravi New", vehicleType: "Bike", reviewNote: null, documentsOnFile: false }]);
    await sendPhoto(waiting.body.verificationToken, "vehicle-photo");

    expect((await admin("post", `/drivers/${driver.id}/decision`, { decision: "ASK_FIX" })).status).toBe(400);
    const asked = await admin("post", `/drivers/${driver.id}/decision`, { decision: "ASK_FIX", reason: "The plate can't be read" });
    expect(asked.body.data.driver).toMatchObject({ status: "PENDING_VERIFICATION", fixing: true, reviewNote: "The plate can't be read" });
    expect(((await admin("get", "/drivers?status=PENDING_VERIFICATION&fixing=true&limit=100")).body.data.items as Array<{ id: string }>).some((item) => item.id === driver.id)).toBe(true);
    await vi.waitFor(() => expect(outside.mail.mock.calls.some(([mail]) => mail.to === driver.email && mail.text.includes("The plate can't be read"))).toBe(true));

    const again = await driver.login();
    expect(again.body.waiting.reviewNote).toBe("The plate can't be read");
    await sendPhoto(again.body.verificationToken, "vehicle-photo");
    await vi.waitFor(async () => expect((await alertsOf(driver.id)).map((alert) => alert.type)).toContain("DRIVER_FIXED"));
    expect((await driver.login()).body.waiting.reviewNote).toBeNull();
    expect((await admin("get", `/drivers/${driver.id}`)).body.data.driver.fixing).toBe(false);

    const approved = await admin("post", `/drivers/${driver.id}/decision`, { decision: "APPROVE" });
    expect(approved.body.data.driver).toMatchObject({ status: "VERIFIED", reviewNote: null, vehiclePlateVerified: true });
    expect(approved.body.data.activity.map((entry: { meta: { summary: string } }) => entry.meta.summary)).toContain("Approved driver Ravi New");
    expect((await driver.login()).status).toBe(200);
  });

  it("is refused with a reason, can be reopened, and an approved driver is suspended with one", async () => {
    const driver = await signUp();
    expect((await admin("post", `/drivers/${driver.id}/decision`, { decision: "SUSPEND", reason: "x" })).status).toBe(409);
    await admin("post", `/drivers/${driver.id}/decision`, { decision: "REJECT", reason: "Under 18" });
    const refused = await driver.login();
    expect([refused.status, refused.body.verificationToken]).toEqual([403, undefined]);
    expect(JSON.stringify(refused.body)).toContain("Under 18");
    await admin("post", `/drivers/${driver.id}/decision`, { decision: "ASK_FIX", reason: "Send your licence" });
    expect((await driver.login()).body.waiting.reviewNote).toBe("Send your licence");
    await admin("post", `/drivers/${driver.id}/decision`, { decision: "APPROVE" });
    expect((await admin("post", `/drivers/${driver.id}/decision`, { decision: "REJECT", reason: "x" })).status).toBe(409);
    const login = await driver.login();
    await admin("post", `/drivers/${driver.id}/decision`, { decision: "SUSPEND", reason: "Rude to customers" });
    expect(JSON.stringify((await driver.login()).body)).toContain("Rude to customers");
    expect((await request(app).get("/api/driver/orders").set("Authorization", `Bearer ${login.body.token}`)).status).toBeGreaterThanOrEqual(401);
    expect((await admin("post", "/drivers/nope/decision", { decision: "APPROVE" })).status).toBe(404);
  });

  it("can be corrected by the admin, but not into a wrong or taken state", async () => {
    const [driver, other] = [await signUp(), await signUp()];
    const patch = (body: object) => admin("patch", `/drivers/${driver.id}`, body);
    expect((await patch({ fullName: "Ravi Kumar", vehicleNumber: "GJ01XY9999", licenseExpiry: "20/05/2031" })).body.data.driver).toMatchObject({ fullName: "Ravi Kumar", vehicleNumber: "GJ01XY9999" });
    expect((await prisma.driver.findUniqueOrThrow({ where: { id: driver.id } })).licenseExpiry).toBe("2031-05-20");
    expect((await patch({ phone: other.phone })).status).toBe(409);
    expect((await patch({ email: other.email })).status).toBe(409);
    expect((await patch({ phone: "12" })).status).toBe(400);
    expect((await patch({ licenseExpiry: "soon" })).status).toBe(400);
    expect((await patch({ licenseExpiry: "01/01/2020", licenseVerified: true })).status).toBe(409);
    expect((await patch({ status: "VERIFIED" })).status).toBe(400);
    expect((await patch({ email: `moved-${randomUUID()}@x.test` })).body.data.driver.emailVerified).toBe(false);
  });
});

describe("a shop", () => {
  const listed = (shop: Shop, extra: object = {}) => ({ id: "nc-shop", name: "Asha", state: "WAITING", phone: "9999999999", inventoryOrganizationId: shop.organizationId, inventoryBranchId: shop.branchId, ...extra });
  const told = (shop: Shop) => prisma.notificationLog.findMany({ where: { organizationId: shop.organizationId, type: "SHOP_LISTING" }, orderBy: { createdAt: "asc" } });

  it("opens with both halves, and hears each decision with its reason", async () => {
    const shop = await createShop(nextArea());
    nearcart.answer = (call) => (call.path.endsWith("/decision") ? { shop: listed(shop, { state: "FIXING" }), before: { approvalStatus: "PENDING", isActive: true } } : listed(shop));
    const { data } = (await admin("get", "/shops/nc-shop")).body;
    expect(data).toMatchObject({ shop: { id: "nc-shop" }, business: { organization: { id: shop.organizationId }, branch: { id: shop.branchId } } });
    expect(JSON.stringify(data)).not.toMatch(/passwordHash/);

    expect((await admin("post", "/shops/nc-shop/decision", { decision: "REJECT" })).status).toBe(400);
    expect((await admin("post", "/shops/nc-shop/decision", { decision: "ASK_FIX", reason: "Shop photo is dark" })).status).toBe(200);
    await vi.waitFor(async () => expect((await told(shop)).map((alert) => alert.body).join()).toContain("Shop photo is dark"));
    expect((await admin("get", "/activity?limit=5")).body.data.items[0].meta).toMatchObject({ summary: "Asked for a fix: Asha", reason: "Shop photo is dark" });
  });

  it("stays away once its owner deleted the account", async () => {
    const shop = await createShop(nextArea());
    nearcart.answer = () => listed(shop, { state: "HIDDEN" });
    await prisma.organization.update({ where: { id: shop.organizationId }, data: { deletedAt: new Date() } });
    for (const decision of ["SHOW", "APPROVE", "ASK_FIX"]) expect((await admin("post", "/shops/nc-shop/decision", { decision, reason: "x" })).status, decision).toBe(409);
    expect(nearcart.calls.some((call) => call.path.endsWith("/decision"))).toBe(false);
  });

  it("is changed in its own app first, then for customers", async () => {
    const shop = await createShop(nextArea());
    nearcart.answer = () => listed(shop);
    expect((await admin("patch", "/shops/nc-shop", { phone: "9876543210", minimumOrderAmount: 99 })).status).toBe(200);
    expect((await prisma.branch.findUniqueOrThrow({ where: { id: shop.branchId } })).phone).toBe("9876543210");
    expect(nearcart.calls.find((call) => call.method === "PATCH")?.body).toEqual({ phone: "9876543210", minimumOrderAmount: 99 });
    await vi.waitFor(async () => expect(await told(shop)).toHaveLength(1));
    nearcart.calls.length = 0;
    await admin("patch", "/shops/nc-shop", { phone: "9999999999" });
    expect(nearcart.calls.some((call) => call.method === "PATCH")).toBe(false);
  });

  it("shows up while its sign-up isn't finished, with what is missing", async () => {
    const [shop, linked] = [await createShop(nextArea()), await createShop(nextArea())];
    nearcart.answer = (call) => (call.path.includes("linked-shops") ? { items: [{ organizationId: linked.organizationId, branchId: null }] } : { items: [] });
    const { items } = (await admin("get", "/unfinished-shops")).body.data as { items: Array<{ branchId: string; missing: string[] }> };
    expect(items.some((item) => item.branchId === linked.branchId)).toBe(false);
    const mine = items.find((item) => item.branchId === shop.branchId)!;
    expect(mine.missing.length).toBeGreaterThan(0);
    expect((await admin("post", `/unfinished-shops/${shop.branchId}/list`)).status).toBe(409);
  });

  it("has people the admin can block, but never another admin", async () => {
    const shop = await createShop(nextArea());
    const manager = (await addMember(shop, "MANAGER")) as { token: string };
    const { userId } = await prisma.organizationMembership.findFirstOrThrow({ where: { organizationId: shop.organizationId, role: "MANAGER" } });
    const read = () => request(app).get("/api/sales-orders").set("Authorization", `Bearer ${manager.token}`).set("x-organization-id", shop.organizationId);
    expect((await read()).status).toBe(200);
    expect((await admin("patch", `/people/${userId}`, { isActive: false })).status).toBe(200);
    expect((await read()).status).toBeGreaterThanOrEqual(401);
    await admin("patch", `/people/${userId}`, { isActive: true });
    expect((await read()).status).toBe(200);
    const boss = await prisma.user.findFirstOrThrow({ where: { platformRole: "SUPER_ADMIN" } });
    expect((await admin("patch", `/people/${boss.id}`, { isActive: false })).status).toBe(403);
    expect((await admin("patch", `/people/${userId}`, { email: boss.email })).status).toBe(409);
  });
});

describe("orders and customers", () => {
  it("shows one order from both sides, finds it a driver, and cancels it with a reason", async () => {
    const shop = await createShop(nextArea());
    const id = await readyOrder(shop);
    const externalOrderId = (await row(id)).externalOrderId!;
    nearcart.answer = () => ({ id: externalOrderId, orderNumber: "NC-1" });
    expect((await admin("get", `/orders/${externalOrderId}`)).body.data).toMatchObject({ order: { id: externalOrderId }, shopOrder: { id, status: "READY" } });

    // Going online already got the new driver this order; take it off them, so the admin can pick.
    const driver = await newDriver(shop);
    await vi.waitFor(async () => expect((await row(id)).assignedDriverId).toBe(driver.driverId));
    expect((await admin("post", `/orders/${externalOrderId}/driver`, { driverId: driver.driverId })).status).toBe(409);
    await prisma.salesOrder.update({ where: { id }, data: { assignedDriverId: null } });
    expect((await admin("post", `/orders/${externalOrderId}/driver`, { driverId: driver.driverId })).status).toBe(200);
    expect((await row(id)).assignedDriverId).toBe(driver.driverId);

    expect((await admin("post", `/orders/${externalOrderId}/cancel`, { reason: "" })).status).toBe(400);
    expect((await admin("post", `/orders/${externalOrderId}/cancel`, { reason: "Shop has closed" })).status).toBe(200);
    expect((await row(id)).status).toBe("CANCELLED");
    const alert = await prisma.notificationLog.findFirstOrThrow({ where: { organizationId: shop.organizationId, type: "ORDER_CUSTOMER_CANCELLED" } });
    expect(alert.body).toContain("Shop has closed");
    expect((await admin("post", `/orders/${externalOrderId}/cancel`, { reason: "again" })).status).toBe(400);
    expect((await admin("post", "/orders/never-arrived/cancel", { reason: "whatever" })).status).toBe(409);
  });

  it("takes a driver who doesn't move off an order, before the goods are picked up", async () => {
    const shop = await createShop(nextArea());
    const id = await readyOrder(shop);
    const externalOrderId = (await row(id)).externalOrderId!;
    nearcart.answer = () => ({ id: externalOrderId });
    const remove = () => admin("post", `/orders/${externalOrderId}/driver/remove`);
    expect((await remove()).status).toBe(409);
    const driver = await newDriver(shop);
    await vi.waitFor(async () => expect((await row(id)).assignedDriverId).toBe(driver.driverId));
    expect((await remove()).status).toBe(200);
    expect((await row(id)).assignedDriverId).toBeNull();
    // The only driver near was just taken off, so looking again must not hand it straight back.
    expect((await admin("get", "/activity?limit=5")).body.data.items.some((item: { meta?: { summary?: string } }) => item.meta?.summary?.startsWith("Took the driver off"))).toBe(true);
    await prisma.salesOrder.update({ where: { id }, data: { assignedDriverId: driver.driverId, status: "OUT_FOR_DELIVERY" } });
    expect((await remove()).status).toBe(409);
  });

  it("looks for the nearest driver again", async () => {
    const shop = await createShop(nextArea());
    const id = await readyOrder(shop);
    const externalOrderId = (await row(id)).externalOrderId!;
    nearcart.answer = () => ({ id: externalOrderId });
    const driver = await newDriver(shop);
    await prisma.salesOrder.update({ where: { id }, data: { assignedDriverId: null } });
    expect((await admin("post", `/orders/${externalOrderId}/driver`, {})).status).toBe(200);
    await vi.waitFor(async () => expect((await row(id)).assignedDriverId).toBe(driver.driverId));
  });

  it("passes customer changes on and writes down who did it", async () => {
    nearcart.answer = () => ({ id: "c1", fullName: "Meena" });
    expect((await admin("patch", "/customers/c1", { isActive: false, reason: "Fake orders" })).status).toBe(200);
    expect(nearcart.calls[0]).toMatchObject({ method: "PATCH", body: { isActive: false } });
    expect(nearcart.calls[0]!.body).not.toHaveProperty("reason");
    expect((await admin("get", "/activity?limit=1")).body.data.items[0].meta).toMatchObject({ summary: "Blocked customer Meena", reason: "Fake orders" });
  });

  it("still shows the driver side while NearCart is away", async () => {
    await signUp();
    nearcart.down = true;
    const { status, body } = await admin("get", "/overview");
    expect([status, body.data.nearcart]).toEqual([200, null]);
    expect(body.data.driversWaiting).toBeGreaterThan(0);
    expect((await admin("get", "/shops")).status).toBeGreaterThanOrEqual(500);
  });
});

it("serves the Admin website, and its page for every address", async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "admin-web-"));
  mkdirSync(path.join(folder, "_expo"));
  writeFileSync(path.join(folder, "index.html"), "<title>NearCart Admin</title>");
  writeFileSync(path.join(folder, "_expo", "app.js"), "1");
  const site = express().use("/admin", adminWeb(folder));
  for (const at of ["/admin", "/admin/", "/admin/shops/abc"]) {
    const page = await request(site).get(at).redirects(1);
    expect([page.status, page.text], at).toEqual([200, "<title>NearCart Admin</title>"]);
    expect(page.headers["cache-control"]).toBe("no-cache");
    expect(page.headers["content-security-policy"]).toContain("default-src 'self'");
  }
  expect((await request(site).get("/admin/_expo/app.js")).headers["cache-control"]).toContain("immutable");
  expect((await request(site).get("/admin/_expo/missing.js")).status).toBe(404);
  expect((await request(site).get("/admin/../package.json")).status).toBe(404);
});
