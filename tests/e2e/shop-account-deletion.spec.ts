/** A helper leaves, an owner leaves, the only owner closes the shop. Nothing personal stays behind. */
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cloud = vi.hoisted(() => ({ remove: vi.fn(async () => true) }));
vi.mock("../../src/modules/uploads/uploads.service", async (original) => ({
  ...(await original<typeof import("../../src/modules/uploads/uploads.service")>()),
  deleteCloudinaryImage: cloud.remove,
}));

import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/config/prisma";
import { getSuperAdminToken } from "../helpers/auth";
import { addMember, areaMaker, createShop, newDriver, pushOrder, type Shop } from "../helpers/goods-payment";

// Salem — dedicated to this file (every geo spec has its own far-apart city).
const nextArea = areaMaker({ lat: 11.6643, lng: 78.146 });
const PASSWORD = "MemberPass123!";
const realUrl = env.NEARCART_SERVICE_URL;
let told: Array<{ path: string; body: unknown }>;
let nearcartStatus: number;

beforeEach(() => {
  told = [];
  nearcartStatus = 200;
  env.NEARCART_SERVICE_URL = "http://nearcart.test";
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const target = new URL(String(url));
    if (target.host !== "nearcart.test") return realFetch(url, init);
    if (target.pathname === "/api/internal/shops/closed") told.push({ path: target.pathname, body: JSON.parse(String(init?.body)) });
    return new Response("{}", { status: nearcartStatus });
  });
});
afterEach(() => {
  env.NEARCART_SERVICE_URL = realUrl;
  vi.restoreAllMocks();
});

const call = (token: string, method: "get" | "post", path: string, body?: object) => request(app)[method](`/api${path}`).set("Authorization", `Bearer ${token}`).send(body);
const remove = (token: string, password = PASSWORD) => call(token, "post", "/auth/delete-account", { password });
const userOf = async (token: string) => (await call(token, "get", "/auth/me")).body.data.id as string;
const states = () => told.map((entry) => (entry.body as { state: string }).state);

/** A shop with one owner who can log in. */
async function shopWithOwner() {
  const shop = await createShop(nextArea());
  await prisma.organizationMembership.updateMany({ where: { organizationId: shop.organizationId }, data: { status: "SUSPENDED" } });
  const { token } = await addMember(shop, "MANAGER");
  const userId = await userOf(token);
  await prisma.organizationMembership.updateMany({ where: { userId }, data: { role: "ORG_ADMIN" } });
  return { shop, token, userId };
}
const isOpen = async (shop: Shop) => (await prisma.organization.findUniqueOrThrow({ where: { id: shop.organizationId } })).deletedAt === null;

describe("deleting an account in the Partner app", () => {
  it("needs the right password, and never deletes NearCart's own accounts", async () => {
    const { shop, token } = await shopWithOwner();
    expect((await request(app).post("/api/auth/delete-account").send({ password: PASSWORD })).status).toBe(401);
    // 401 would sign the app out.
    expect((await remove(token, "not it")).status).toBe(403);
    expect(told).toEqual([]);
    expect(await isOpen(shop)).toBe(true);
    const admin = await getSuperAdminToken();
    expect((await remove(admin, "wrong")).status).toBe(403);
    expect((await call(admin, "get", "/auth/me")).status).toBe(200);
  });

  it("lets a helper leave while the shop goes on", async () => {
    const { shop, token: owner } = await shopWithOwner();
    const { token } = await addMember(shop, "STAFF");
    const userId = await userOf(token);
    expect((await call(token, "get", "/auth/delete-account")).body.data).toEqual({ closes: [] });
    expect((await remove(token)).body.data).toEqual({ closed: [] });

    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(user).toMatchObject({ fullName: "Deleted user", isActive: false, email: `deleted-${userId}@deleted.nearcart.local` });
    expect(await prisma.deviceToken.count({ where: { ownerType: "USER", ownerId: userId } })).toBe(0);
    expect((await call(token, "get", "/auth/me")).status).toBe(401);
    expect(told).toEqual([]);
    expect(await isOpen(shop)).toBe(true);
    expect((await call(owner, "get", "/auth/me")).status).toBe(200);
  });

  it("an owner with a second owner leaves; the last one closes the shop", async () => {
    const { shop, token, userId } = await shopWithOwner();
    const { token: second } = await addMember(shop, "MANAGER");
    await prisma.organizationMembership.updateMany({ where: { userId: await userOf(second) }, data: { role: "ORG_ADMIN" } });
    const { token: helper } = await addMember(shop, "STAFF");
    const driver = await newDriver(shop);
    await prisma.driver.update({ where: { id: driver.driverId }, data: { shopBranchId: shop.branchId } });
    await prisma.branch.update({ where: { id: shop.branchId }, data: { phone: "9811111111", upiId: "shop@bank", shopPhotoUrl: "https://res.cloudinary.com/x/shop.jpg" } });
    await prisma.customer.create({ data: { organizationId: shop.organizationId, name: "Meena Shah", phone: "9822222222", address: { line: "4 Rose Lane" } } });

    expect((await call(token, "get", "/auth/delete-account")).body.data.closes).toEqual([]);
    expect((await remove(token)).status).toBe(200);
    expect(await isOpen(shop)).toBe(true);
    expect(await prisma.organizationMembership.count({ where: { userId, status: "ACTIVE" } })).toBe(0);

    expect((await call(second, "get", "/auth/delete-account")).body.data.closes).toHaveLength(1);
    expect((await remove(second)).body.data.closed).toHaveLength(1);
    expect(states()).toEqual(["HIDDEN", "GONE"]);
    expect(await isOpen(shop)).toBe(false);
    expect(await prisma.branch.findUniqueOrThrow({ where: { id: shop.branchId } })).toMatchObject({ isActive: false, phone: null, upiId: null, shopPhotoUrl: null });
    expect(cloud.remove).toHaveBeenCalledWith("https://res.cloudinary.com/x/shop.jpg");
    const book = await prisma.customer.findMany({ where: { organizationId: shop.organizationId } });
    expect(JSON.stringify(book)).not.toMatch(/Meena|9822222222|Rose Lane/);
    // Its own driver becomes a driver for everybody.
    expect((await prisma.driver.findUniqueOrThrow({ where: { id: driver.driverId } })).shopBranchId).toBeNull();
    // The helper's app hears that the shop is gone.
    expect((await call(helper, "get", "/auth/me")).body.data.memberships).toEqual([]);
  });

  it("waits for open orders, and shows the shop again when one slips in", async () => {
    const { shop, token } = await shopWithOwner();
    const id = await pushOrder(shop);
    const orderId = typeof id === "string" ? id : (await prisma.salesOrder.findFirstOrThrow({ where: { organizationId: shop.organizationId } })).id;
    const refused = await remove(token);
    expect([refused.status, refused.body.errors?.code]).toEqual([409, "ORDERS_OPEN"]);
    expect(refused.body.message).toContain("still has an open order");
    expect(told).toEqual([]);

    await prisma.salesOrder.update({ where: { id: orderId }, data: { status: "CANCELLED" } });
    // Between the look and the closing, a customer orders.
    const real = globalThis.fetch;
    vi.mocked(globalThis.fetch).mockImplementationOnce(async (url, init) => {
      await prisma.salesOrder.update({ where: { id: orderId }, data: { status: "PENDING" } });
      return real(url, init);
    });
    expect((await remove(token)).body.message).toBe("A new order came in just now. Finish or cancel it first.");
    expect(states()).toEqual(["HIDDEN", "OPEN"]);
    expect(await isOpen(shop)).toBe(true);
    expect((await call(token, "get", "/auth/me")).status).toBe(200);
  });

  it("does nothing while NearCart can't be reached: customers would still see the shop", async () => {
    const { shop, token } = await shopWithOwner();
    nearcartStatus = 500;
    expect((await remove(token)).status).toBe(503);
    expect(await isOpen(shop)).toBe(true);
    nearcartStatus = 200;
    expect((await remove(token)).status).toBe(200);
  });

  it("a typing mistake in the current password doesn't sign anybody out", async () => {
    const { token } = await shopWithOwner();
    const answer = await call(token, "post", "/auth/change-password", { currentPassword: "WrongPass123!", newPassword: "BrandNew123!" });
    expect([answer.status, answer.body.message]).toEqual([403, "Current password is incorrect"]);
  });
});

describe("a shop with two owners", () => {
  const change = (shop: Shop, token: string, userId: string, body: object) =>
    request(app).patch(`/api/users/${userId}`).set("Authorization", `Bearer ${token}`).set("x-organization-id", shop.organizationId).send(body);

  it("can change who runs it, but always keeps one, and NearCart's admin doesn't count", async () => {
    const { shop, token, userId } = await shopWithOwner();
    // Support staff with a row in the shop: not somebody who runs it.
    const { token: support } = await addMember(shop, "MANAGER");
    const supportId = await userOf(support);
    await prisma.organizationMembership.updateMany({ where: { userId: supportId }, data: { role: "ORG_ADMIN" } });
    await prisma.user.update({ where: { id: supportId }, data: { platformRole: "SUPER_ADMIN" } });
    expect((await call(token, "get", "/auth/delete-account")).body.data.closes).toHaveLength(1);
    expect((await change(shop, token, userId, { role: "MANAGER" })).status).toBe(409);

    // The shop is sold: the new owner comes in, the old one goes.
    const { token: buyer } = await addMember(shop, "MANAGER");
    const buyerId = await userOf(buyer);
    expect((await change(shop, token, buyerId, { role: "ORG_ADMIN" })).status).toBe(200);
    expect((await call(token, "get", "/auth/delete-account")).body.data.closes).toEqual([]);
    expect((await change(shop, buyer, userId, { status: "SUSPENDED" })).status).toBe(200);
    expect((await call(token, "get", "/auth/me")).body.data.memberships).toEqual([]);
    expect((await change(shop, buyer, buyerId, { role: "STAFF" })).status).toBe(409);
  });
});
