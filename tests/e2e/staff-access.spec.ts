/** A helper joins, is made manager, joins a second shop, and leaves: what the app and website are told. */
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import * as redis from "../../src/config/redis";
import * as mailer from "../../src/utils/mailer";
import { areaMaker, createShop, type Shop } from "../helpers/goods-payment";
import { uniqueSuffix } from "../helpers/ids";

const nextArea = areaMaker({ lat: 12.3051, lng: 76.6551 });
const PASSWORD = "Helper@123";

let mails: Array<{ to: string; subject: string; text: string }>;
beforeEach(() => {
  mails = [];
  const rows = new Map<string, string>();
  vi.spyOn(redis, "getRedisClient").mockReturnValue({
    status: "ready",
    get: async (key: string) => rows.get(key) ?? null,
    set: async (key: string, value: string) => (rows.set(key, value), "OK" as const),
    del: async (key: string) => Number(rows.delete(key)),
    ttl: async () => 60,
    call: async () => null,
    setIfNotExists: async (key: string, value: string) => (rows.has(key) ? false : (rows.set(key, value), true)),
    eval: async (_script: string, [key]: string[], [hash]: (string | number)[]) => (JSON.parse(rows.get(key!) ?? "{}").codeHash === hash ? (rows.delete(key!), "MATCH") : "MISMATCH"),
  } as unknown as redis.AppRedisClient);
  vi.spyOn(mailer, "sendMail").mockImplementation(async (mail) => {
    mails.push({ to: mail.to, subject: mail.subject, text: mail.text! });
    return { delivered: true };
  });
});
afterEach(() => vi.restoreAllMocks());

const as = (token: string, organizationId: string) => (method: "get" | "post" | "patch", path: string, body?: object) => {
  const call = request(app)[method](`/api${path}`).set("authorization", `Bearer ${token}`).set("x-organization-id", organizationId);
  return body ? call.send(body) : call;
};
const owner = (shop: Shop) => as(shop.token, shop.organizationId);
const post = (path: string, body: object) => request(app).post(`/api${path}`).send(body);

/** Joins the way the mail says: "Forgot password?" in the app. */
async function choosePassword(email: string) {
  expect((await post("/auth/forgot-password", { email })).status).toBe(200);
  const code = mails.at(-1)!.text.match(/\b\d{6}\b/)![0];
  expect((await post("/auth/reset-password-code", { email, code, password: PASSWORD })).status).toBe(200);
  const login = await post("/auth/login", { email, password: PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  return login.body.data.token as string;
}

describe("a helper of the shop", () => {
  it("is invited, works, becomes manager without logging in again, and is locked out at once when removed", async () => {
    const shop = await createShop(nextArea());
    const email = `helper-${uniqueSuffix()}@example.test`;
    const added = await owner(shop)("post", "/users", { fullName: "Ramesh Helper", email, role: "STAFF" });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect(added.body.data).toMatchObject({ accessLink: { sentTo: email }, user: { status: "INVITED", passwordSetupRequired: true } });

    const { name } = await prisma.organization.findUniqueOrThrow({ where: { id: shop.organizationId } });
    expect(mails.at(-1)).toMatchObject({ to: email, subject: `${name} added you on NearCart` });
    expect(mails.at(-1)!.text).toContain("Partner app");

    const token = await choosePassword(email);
    const helper = as(token, shop.organizationId);
    const id = added.body.data.user.id as string;
    expect((await helper("get", "/auth/me")).body.data).toMatchObject({ role: "STAFF", activeOrganizationId: shop.organizationId });
    // A helper can't add people or see who is in the shop.
    expect((await helper("get", "/users")).status).toBe(403);

    expect((await owner(shop)("patch", `/users/${id}`, { role: "MANAGER" })).status).toBe(200);
    expect((await helper("get", "/auth/me")).body.data).toMatchObject({ role: "MANAGER" });

    expect((await owner(shop)("patch", `/users/${id}`, { status: "SUSPENDED" })).status).toBe(200);
    expect((await helper("get", "/sales-orders")).status).toBe(403);
    expect((await helper("get", "/auth/me")).body.data).toMatchObject({ activeOrganizationId: null, memberships: [] });

    expect((await owner(shop)("patch", `/users/${id}`, { status: "ACTIVE" })).status).toBe(200);
    expect((await helper("get", "/sales-orders")).status).toBe(200);
  });

  it("sees a second shop at once, with the role they have there, and falls back to it when the first lets them go", async () => {
    const [first, second] = [await createShop(nextArea()), await createShop(nextArea())];
    const email = `two-shops-${uniqueSuffix()}@example.test`;
    const added = await owner(first)("post", "/users", { fullName: "Two Shops", email, role: "MANAGER" });
    const token = await choosePassword(email);
    const id = added.body.data.user.id as string;

    // They have an account already: no mail, straight in.
    mails = [];
    const again = await owner(second)("post", "/users", { fullName: "Two Shops", email, role: "STAFF" });
    expect(again.body.data).toMatchObject({ accessLink: null, user: { status: "ACTIVE" } });
    expect(mails).toEqual([]);

    expect((await as(token, first.organizationId)("get", "/auth/me")).body.data).toMatchObject({ role: "MANAGER", activeOrganizationId: first.organizationId });
    expect((await as(token, second.organizationId)("get", "/auth/me")).body.data).toMatchObject({ role: "STAFF", activeOrganizationId: second.organizationId });

    expect((await owner(first)("patch", `/users/${id}`, { status: "SUSPENDED" })).status).toBe(200);
    expect((await as(token, first.organizationId)("get", "/auth/me")).body.data).toMatchObject({ role: "STAFF", activeOrganizationId: second.organizationId });
  });

  it("who was removed before choosing a password can be invited again; the last owner can't leave", async () => {
    const shop = await createShop(nextArea());
    const email = `late-${uniqueSuffix()}@example.test`;
    const id = (await owner(shop)("post", "/users", { fullName: "Late Helper", email, role: "STAFF" })).body.data.user.id as string;
    expect((await owner(shop)("patch", `/users/${id}`, { status: "SUSPENDED" })).status).toBe(200);
    expect((await owner(shop)("patch", `/users/${id}`, { status: "INVITED" })).status).toBe(200);
    expect((await owner(shop)("post", `/users/${id}/access-link`)).body.data).toMatchObject({ sentTo: email });
    await choosePassword(email);
    const people = (await owner(shop)("get", "/users")).body.data as Array<{ id: string; status: string; role: string }>;
    expect(people.find((person) => person.id === id)?.status).toBe("ACTIVE");
    const boss = people.find((person) => person.role === "ORG_ADMIN")!;
    expect((await owner(shop)("patch", `/users/${boss.id}`, { status: "SUSPENDED" })).status).toBe(409);
  });
});
