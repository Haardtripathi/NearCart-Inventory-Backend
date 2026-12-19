/**
 * Chat about an order (owner's decisions 2026-12-19): customer–shop, customer–driver, shop–driver.
 * Mostly about who may read and write what, and that no message is lost, doubled or reordered.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

const push = vi.hoisted(() => ({ staff: vi.fn(), driver: vi.fn(), event: vi.fn() }));
vi.mock("../../src/services/push-notification.service", async (original) => ({
  ...(await original<object>()),
  sendPushToOrgStaff: push.staff,
  sendPushToDriver: push.driver,
}));
vi.mock("../../src/services/order-event-webhook.service", async (original) => ({
  ...(await original<object>()),
  notifyOrderEvent: push.event,
}));

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { getSuperAdminToken } from "../helpers/auth";
import { createOrgWithGeoBranch, createTestVariant } from "../helpers/catalog";
import { setupVerifiedDriver } from "../helpers/driver";
import { uniqueSuffix } from "../helpers/ids";

const INTERNAL = process.env.MARKETPLACE_INTERNAL_TOKEN!;
const HOUR = 60 * 60_000;
let area = 0;
let n = 0;
const message = (text: string) => ({ clientMessageId: `msg-${uniqueSuffix()}-${(n += 1)}`, text });

async function setup({ withDriver = true } = {}) {
  area += 1;
  const at = { latitude: 15.3, longitude: 74.1 + area * 0.5 };
  const token = await getSuperAdminToken();
  const { organizationId, branchId } = await createOrgWithGeoBranch(token, at);
  const variant = await createTestVariant(token, organizationId);
  const externalOrderId = `nc-chat-${uniqueSuffix()}`;
  const base = `/api/internal/marketplace/organizations/${organizationId}/sales-orders`;
  const created = await request(app).post(base).set("x-internal-service-token", INTERNAL).send({
    branchId,
    externalOrderId,
    customer: { name: "Diya", phone: `9${Math.floor(100000000 + Math.random() * 899999999)}`, addressLine: "1 Chat Street", ...at },
    items: [{ inventoryProductId: variant.productId, inventoryVariantId: null, quantity: 1, unitPrice: 25 }],
  });
  expect(created.status).toBe(201);
  const id = created.body.data.salesOrderId as string;

  const driver = withDriver ? await setupVerifiedDriver(token, at) : null;
  const assign = (driverId: string | null) =>
    prisma.salesOrder.update({ where: { id }, data: { status: "READY", assignedDriverId: driverId, assignedAt: new Date() } });
  const accept = (driverToken: string) =>
    request(app).post(`/api/driver/orders/${id}/accept`).set("Authorization", `Bearer ${driverToken}`);
  if (driver) {
    await assign(driver.driverId);
    expect((await accept(driver.token)).status).toBe(200);
  }

  const call = (path: string, headers: Record<string, string>) => ({
    list: async () => (await request(app).get(path).set(headers)).body.data?.items as Array<Record<string, any>>,
    read: (room: string, query = "") => request(app).get(`${path}/${room}/messages${query}`).set(headers),
    send: (room: string, body: object) => request(app).post(`${path}/${room}/messages`).set(headers).send(body),
    seen: (room: string, seq: number) => request(app).post(`${path}/${room}/read`).set(headers).send({ seq }),
  });
  Object.values(push).forEach((fn) => fn.mockClear()); // not the alerts about the order itself
  const staffHeaders = { Authorization: `Bearer ${token}`, "x-organization-id": organizationId };
  return {
    id, token, at, organizationId, externalOrderId, driver, assign, accept, staffHeaders,
    customer: call(`${base}/by-external/${externalOrderId}/chats`, { "x-internal-service-token": INTERNAL }),
    shop: call(`/api/sales-orders/${id}/chats`, staffHeaders),
    asDriver: (driverToken: string) => call(`/api/driver/orders/${id}/chats`, { Authorization: `Bearer ${driverToken}` }),
  };
}

beforeEach(() => Object.values(push).forEach((fn) => fn.mockReset().mockResolvedValue(undefined)));

describe("order chat", () => {
  it("customer and shop write to each other, with unread counts that clear", async () => {
    const s = await setup({ withDriver: false });
    expect((await s.customer.list()).map((chat) => chat.room)).toEqual(["CUSTOMER_SHOP"]);

    const sent = await s.customer.send("CUSTOMER_SHOP", message("  Is it ready? મારો ઓર્ડર 🙏  "));
    expect(sent.status).toBe(201);
    expect(sent.body.data).toMatchObject({ seq: 1, mine: true, body: "Is it ready? મારો ઓર્ડર 🙏" });
    expect(push.staff).toHaveBeenCalledTimes(1);
    // The alert says who wrote, never what.
    expect(JSON.stringify(push.staff.mock.calls[0])).not.toContain("Is it ready");

    const [chat] = await s.shop.list();
    expect(chat).toMatchObject({ name: "Diya", unread: 1, canWrite: true, lastMessage: { mine: false } });
    const order = await request(app).get(`/api/sales-orders/${s.id}`).set(s.staffHeaders);
    expect(order.body.data.unreadMessages).toBe(1);

    const page = await s.shop.read("CUSTOMER_SHOP");
    expect(page.body.data.messages).toHaveLength(1);
    expect(page.body.data.messages[0].mine).toBe(false);
    await s.shop.seen("CUSTOMER_SHOP", 1);
    expect((await s.shop.list())[0]!.unread).toBe(0);
    expect((await s.customer.list())[0]!.seenSeq).toBe(1);

    await s.shop.send("CUSTOMER_SHOP", message("Yes!"));
    expect(push.event).toHaveBeenCalledWith(expect.objectContaining({ eventType: "CHAT_MESSAGE", chat: { room: "CUSTOMER_SHOP", senderName: null } }));
    const fresh = await s.customer.read("CUSTOMER_SHOP", "?after=1");
    expect(fresh.body.data.messages.map((item: { body: string }) => item.body)).toEqual(["Yes!"]);
    // The customer never learns which staff member wrote; a colleague does.
    expect(fresh.body.data.messages[0].authorName).toBeNull();
    expect((await s.shop.read("CUSTOMER_SHOP", "?after=1")).body.data.messages[0].authorName).toBeTruthy();
  });

  it("the same message sent again, also at the same moment, is one message", async () => {
    const s = await setup({ withDriver: false });
    const body = message("only once");
    const replies = await Promise.all([1, 2, 3].map(() => s.customer.send("CUSTOMER_SHOP", body)));
    expect(replies.map((reply) => reply.status)).toEqual([201, 201, 201]);
    expect(new Set(replies.map((reply) => reply.body.data.id)).size).toBe(1);
    expect((await s.shop.read("CUSTOMER_SHOP")).body.data.messages).toHaveLength(1);
  });

  it("both sides writing at once: every message arrives, numbered without gaps", async () => {
    const s = await setup({ withDriver: false });
    const replies = await Promise.all(
      Array.from({ length: 10 }, (_, i) => (i % 2 ? s.shop : s.customer).send("CUSTOMER_SHOP", message(`m${i}`))),
    );
    expect(replies.every((reply) => reply.status === 201)).toBe(true);
    const seqs = (await s.shop.read("CUSTOMER_SHOP")).body.data.messages.map((item: { seq: number }) => item.seq);
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("a driver gets a chat only after accepting, and another driver gets a fresh one", async () => {
    const s = await setup();
    const first = s.asDriver(s.driver!.token);
    expect((await first.send("CUSTOMER_DRIVER", message("On my way"))).status).toBe(201);
    expect((await first.send("SHOP_DRIVER", message("Ready?"))).status).toBe(201);
    await s.customer.send("CUSTOMER_DRIVER", message("Gate code is 4411"));

    expect(push.driver.mock.calls.at(-1)![1].data).toEqual({ type: "CHAT_MESSAGE", chatOrderId: s.id, chatRoom: `CUSTOMER_DRIVER-${s.driver!.driverId}` });
    // What the customer has on screen when the driver changes.
    const opened = (await s.customer.list()).find((chat) => chat.kind === "CUSTOMER_DRIVER")!.room;

    const second = await setupVerifiedDriver(s.token, s.at);
    await s.assign(second.driverId);
    const next = s.asDriver(second.token);
    expect(await next.list()).toEqual([]);
    expect((await next.read("CUSTOMER_DRIVER")).status).toBe(404);

    // The driver before: nothing to read, nothing to write.
    expect((await first.read("CUSTOMER_DRIVER")).status).toBe(404);
    expect((await first.send("CUSTOMER_DRIVER", message("still me"))).status).toBe(404);

    expect((await s.accept(second.token)).status).toBe(200);
    expect((await next.read("CUSTOMER_DRIVER")).body.data.messages).toEqual([]);

    // The customer keeps the old chat to read, and cannot write in it.
    const rooms = (await s.customer.list()).filter((chat) => chat.kind === "CUSTOMER_DRIVER");
    expect(rooms.map((chat) => [chat.current, chat.canWrite])).toEqual([[true, true], [false, false]]);
    const old = rooms[1]!.room;
    // Same name as before, so a half-written message can't reach the new driver.
    expect(old).toBe(opened);
    expect((await s.customer.read(old)).body.data.messages).toHaveLength(2);
    expect((await s.customer.send(old, message("hello?"))).status).toBe(409);
    // Nor can the new driver open it by its id.
    expect((await next.read(old)).status).toBe(404);
  });

  it("nobody can open a chat that isn't theirs", async () => {
    const s = await setup();
    const other = await setup({ withDriver: false });
    await s.asDriver(s.driver!.token).send("SHOP_DRIVER", message("secret for the shop"));
    await s.customer.send("CUSTOMER_SHOP", message("secret from the customer"));

    expect((await s.customer.read("SHOP_DRIVER")).status).toBe(404);
    expect((await s.asDriver(s.driver!.token).read("CUSTOMER_SHOP")).status).toBe(404);
    expect((await s.shop.read("CUSTOMER_DRIVER")).status).toBe(404);
    expect((await other.asDriver(s.driver!.token).read("CUSTOMER_SHOP")).status).toBe(404);
    const wrongShop = await request(app).get(`/api/sales-orders/${s.id}/chats`).set(other.staffHeaders);
    expect(wrongShop.status).toBe(404);
    const noLogin = await request(app).get(`/api/sales-orders/${s.id}/chats`);
    expect(noLogin.status).toBe(401);
    const chat = await prisma.orderChat.findFirstOrThrow({ where: { salesOrderId: s.id, kind: "SHOP_DRIVER" } });
    expect((await s.customer.read(chat.id)).status).toBe(404);
  });

  it("closes 1 hour (driver) and 48 hours (shop) after delivery, and at once when cancelled", async () => {
    const s = await setup();
    const driver = s.asDriver(s.driver!.token);
    const body = message("before closing");
    await driver.send("CUSTOMER_DRIVER", body);
    const deliveredAgo = (ms: number) =>
      prisma.salesOrder.update({ where: { id: s.id }, data: { status: "DELIVERED", deliveredAt: new Date(Date.now() - ms) } });

    await deliveredAgo(0.9 * HOUR);
    expect((await driver.send("CUSTOMER_DRIVER", message("in time"))).status).toBe(201);
    await deliveredAgo(1.1 * HOUR);
    const late = await driver.send("CUSTOMER_DRIVER", message("too late"));
    expect(late.status).toBe(409);
    expect(late.body.errors.code).toBe("CHAT_CLOSED");
    // A retry of one that did arrive is not an error.
    expect((await driver.send("CUSTOMER_DRIVER", body)).status).toBe(201);
    expect((await driver.read("CUSTOMER_DRIVER")).body.data.messages).toHaveLength(2);

    await deliveredAgo(47 * HOUR);
    expect((await s.customer.send("CUSTOMER_SHOP", message("an egg was broken"))).status).toBe(201);
    await deliveredAgo(49 * HOUR);
    expect((await s.customer.send("CUSTOMER_SHOP", message("too late"))).status).toBe(409);

    await prisma.salesOrder.update({ where: { id: s.id }, data: { status: "CANCELLED" } });
    const [chat] = await s.customer.list();
    expect(chat).toMatchObject({ canWrite: false, quickReplies: [] });
    expect((await s.customer.read("CUSTOMER_SHOP")).body.data.messages).toHaveLength(1);
  });

  it("refuses empty and endless texts and floods, and pages through a long chat", async () => {
    const s = await setup({ withDriver: false });
    expect((await s.customer.send("CUSTOMER_SHOP", message("   "))).status).toBe(400);
    expect((await s.customer.send("CUSTOMER_SHOP", message("x".repeat(501)))).status).toBe(400);
    for (let i = 0; i < 20; i += 1) expect((await s.customer.send("CUSTOMER_SHOP", message(`m${i}`))).status).toBe(201);
    expect((await s.customer.send("CUSTOMER_SHOP", message("one too many"))).status).toBe(429);
    // One alert, not twenty, while the shop hasn't looked.
    expect(push.staff).toHaveBeenCalledTimes(1);

    const chat = await prisma.orderChat.findFirstOrThrow({ where: { salesOrderId: s.id } });
    await prisma.orderChatMessage.createMany({
      data: Array.from({ length: 40 }, (_, i) => ({ chatId: chat.id, seq: 21 + i, side: "SHOP" as const, body: `s${i}`, clientMessageId: `bulk-${i}` })),
    });
    await prisma.orderChat.update({ where: { id: chat.id }, data: { lastSeq: 60 } });
    const newest = (await s.customer.read("CUSTOMER_SHOP")).body.data;
    expect([newest.messages[0].seq, newest.messages.at(-1).seq, newest.hasMore]).toEqual([11, 60, true]);
    const older = (await s.customer.read("CUSTOMER_SHOP", "?before=11")).body.data;
    expect([older.messages[0].seq, older.messages.at(-1).seq, older.hasMore]).toEqual([1, 10, false]);
    // Reading never goes backwards.
    await s.customer.seen("CUSTOMER_SHOP", 60);
    await s.customer.seen("CUSTOMER_SHOP", 5);
    expect((await s.customer.list())[0]!.unread).toBe(0);
  });
});
