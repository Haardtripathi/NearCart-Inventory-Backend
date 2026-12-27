/**
 * Chat about an order (owner's decisions 2026-12-19): customer–shop, customer–driver, shop–driver.
 * Mostly about who may read and write what, and that no message is lost, doubled or reordered.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import sharp from "sharp";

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

const cloud = vi.hoisted(() => ({ upload: vi.fn(), remove: vi.fn() }));
vi.mock("../../src/modules/uploads/uploads.service", async (original) => ({
  ...(await original<object>()),
  uploadImageToCloudinary: cloud.upload,
  deleteCloudinaryImage: cloud.remove,
}));

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { deleteOldChatPhotos } from "../../src/jobs/driver-photo-cleanup";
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
    photo: (room: string, clientMessageId: string, file: Buffer) =>
      request(app).post(`${path}/${room}/photos`).set(headers).field("clientMessageId", clientMessageId).attach("photo", file, { filename: "p.jpg", contentType: "image/jpeg" }),
    photoJson: (room: string, clientMessageId: string, file: Buffer) =>
      request(app).post(`${path}/${room}/photos`).set(headers).send({ clientMessageId, photo: file.toString("base64") }),
    seen: (room: string, seq: number) => request(app).post(`${path}/${room}/read`).set(headers).send({ seq }),
    report: (room: string, id: string, reason: string) =>
      request(app).post(`${path}/${room}/messages/${id}/report`).set(headers).send({ reason }),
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
  it("accepts private reports from recipients once and lets platform support review them", async () => {
    const s = await setup();
    const other = await setup({ withDriver: false });
    const room = (await s.customer.list()).find((chat) => chat.kind === "CUSTOMER_DRIVER")!.room;
    const driver = s.asDriver(s.driver!.token);
    const messageId = (await driver.send(room, message("Reported text"))).body.data.id;
    expect((await driver.report(room, messageId, "Own message")).status).toBe(404);
    expect((await s.customer.report("CUSTOMER_SHOP", messageId, "Wrong room")).status).toBe(404);
    expect((await other.customer.report(room, messageId, "Wrong order")).status).toBe(404);
    const reports = await Promise.all([
      s.customer.report(room, messageId, "Harassment"),
      s.customer.report(room, messageId, "Harassment"),
    ]);
    expect(reports.map((response) => response.status)).toEqual([201, 201]);
    const { id } = reports[0]!.body.data;
    expect(reports[1]!.body.data.id).toBe(id);
    // The admins hear about it once, however often it is sent.
    const rang = () => prisma.adminAlert.findMany({ where: { type: "CHAT_REPORT", data: { path: "$.reportId", equals: id } } });
    await vi.waitFor(async () => expect(await rang()).toHaveLength(1));
    expect((await request(app).get("/api/platform/chat-reports").set("Authorization", `Bearer ${s.driver!.token}`)).status).toBe(401);
    const admin = { Authorization: `Bearer ${s.token}` };
    const waiting = async () => (await request(app).get("/api/admin/overview").set(admin)).body.data.chatReports as number;
    const before = await waiting();
    const inbox = await request(app).get("/api/platform/chat-reports").set(admin);
    expect(inbox.status).toBe(200);
    expect(inbox.body.data.items).toEqual([expect.objectContaining({
      id, reason: "Harassment", message: expect.objectContaining({ id: messageId, body: "Reported text" }),
    })]);
    const review = await request(app).post(`/api/platform/chat-reports/${id}/review`).set(admin);
    expect(review.status).toBe(200);
    expect(review.body.data.reviewedAt).toBeTruthy();
    expect(await waiting()).toBe(before - 1);
    expect((await request(app).get("/api/platform/chat-reports").set(admin)).body.data.items).toEqual([]);

    const receivedByShop = (await s.customer.send("CUSTOMER_SHOP", message("Message for the shop"))).body.data.id;
    const receivedByDriver = (await s.customer.send(room, message("Message for the driver"))).body.data.id;
    expect((await s.shop.report("CUSTOMER_SHOP", receivedByShop, "Shop report")).status).toBe(201);
    expect((await driver.report(room, receivedByDriver, "Driver report")).status).toBe(201);
    await s.assign(null);
    expect((await driver.report(room, receivedByDriver, "Driver report")).status).toBe(404);
    const staffReports = await request(app).get("/api/platform/chat-reports").set(admin);
    expect(staffReports.body.data.items.map((item: { side: string }) => item.side).sort()).toEqual(["DRIVER", "SHOP"]);
  });

  it("customer and shop write to each other, with unread counts that clear", async () => {
    const s = await setup({ withDriver: false });
    expect((await s.customer.list()).map((chat) => chat.room)).toEqual(["CUSTOMER_SHOP"]);

    const sent = await s.customer.send("CUSTOMER_SHOP", message("  Is it ready? મારો ઓર્ડર 🙏  "));
    expect(sent.status).toBe(201);
    expect(sent.body.data).toMatchObject({ seq: 1, mine: true, body: "Is it ready? મારો ઓર્ડર 🙏" });
    expect(push.staff).toHaveBeenCalledTimes(1);
    expect(push.staff.mock.calls[0]![1]).toMatchObject({
      title: "New order message",
      body: "Open NearCart to read and reply.",
    });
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

    // What the customer has on screen when the driver changes.
    const opened = (await s.customer.list()).find((chat) => chat.kind === "CUSTOMER_DRIVER")!.room;
    expect(push.driver.mock.calls.at(-1)![1].data).toEqual({ type: "CHAT_MESSAGE", chatOrderId: s.id, chatRoom: opened });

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

  it("keeps rooms and unread counts separate when the same driver returns", async () => {
    const s = await setup();
    const driver = s.driver!;
    const asDriver = s.asDriver(driver.token);
    const legacyRoom = `CUSTOMER_DRIVER-${driver.driverId}`;
    await prisma.orderChat.create({
      data: {
        salesOrderId: s.id,
        kind: "CUSTOMER_DRIVER",
        driverId: driver.driverId,
        lastSeq: 1,
        messages: { create: { seq: 1, side: "CUSTOMER", clientMessageId: "legacy-message", body: "Message saved before the upgrade" } },
      },
    });
    expect((await s.customer.read(legacyRoom)).body.data.messages).toHaveLength(1);
    expect((await asDriver.read(legacyRoom)).status).toBe(404);
    const oldRoom = (await s.customer.list()).find((chat) => chat.kind === "CUSTOMER_DRIVER")!.room;
    const original = message("Gate code for the first assignment");
    expect((await s.customer.send(oldRoom, original)).status).toBe(201);
    const unread = async () => {
      const orders = await request(app).get("/api/driver/orders").set("Authorization", `Bearer ${driver.token}`);
      expect(orders.status).toBe(200);
      return orders.body.data.find((order: { id: string }) => order.id === s.id)?.unreadMessages;
    };
    expect(await unread()).toBe(1);

    await s.assign(null);
    expect((await asDriver.read(oldRoom)).status).toBe(404);
    await s.assign(driver.driverId);
    expect((await s.accept(driver.token)).status).toBe(200);
    const rooms = (await s.customer.list()).filter((chat) => chat.kind === "CUSTOMER_DRIVER");
    expect(rooms.map(({ current, canWrite }) => [current, canWrite])).toEqual([[true, true], [false, false], [false, false]]);
    const newRoom = rooms[0]!.room;
    expect(newRoom).not.toBe(oldRoom);
    expect(rooms.slice(1).map(({ room }) => room)).toEqual(expect.arrayContaining([legacyRoom, oldRoom]));
    expect(await unread()).toBe(0);
    expect((await asDriver.read(oldRoom)).status).toBe(404);
    expect((await asDriver.seen(oldRoom, 1)).status).toBe(404);
    expect((await s.customer.read(oldRoom)).body.data.messages).toHaveLength(1);
    expect((await asDriver.read(newRoom)).body.data.messages).toEqual([]);
    expect((await s.customer.send(oldRoom, original)).status).toBe(201);
    expect((await s.customer.send(oldRoom, message("stale draft"))).status).toBe(409);
    expect((await s.customer.send(newRoom, message("New assignment"))).status).toBe(201);
    expect(await unread()).toBe(1);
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

  it("rejects a message if the assignment changes after the room was opened and before the write", async () => {
    const s = await setup();
    const first = s.asDriver(s.driver!.token);
    expect((await first.send("CUSTOMER_DRIVER", message("I am on my way"))).status).toBe(201);
    const archivedRoom = (await s.customer.list()).find((chat) => chat.kind === "CUSTOMER_DRIVER")!.room;
    const replacement = await setupVerifiedDriver(s.token, s.at);
    push.event.mockClear();

    const transaction = prisma.$transaction.bind(prisma);
    const gate = vi.spyOn(prisma, "$transaction").mockImplementationOnce((...args) =>
      s.assign(replacement.driverId).then(() => Reflect.apply(transaction, prisma, args)),
    );
    try {
      expect((await first.send(archivedRoom, message("stale send"))).status).toBe(404);
      expect(gate).toHaveBeenCalledTimes(1);
    } finally {
      gate.mockRestore();
    }

    expect(push.event).not.toHaveBeenCalled();
    const archived = (await s.customer.read(archivedRoom)).body.data;
    expect(archived.messages.map(({ body }: { body: string }) => body)).toEqual(["I am on my way"]);
    expect((await s.accept(replacement.token)).status).toBe(200);
    const newChat = await s.asDriver(replacement.token).read("CUSTOMER_DRIVER");
    expect(newChat.body.data.messages).toEqual([]);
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
    const changed = await driver.send("CUSTOMER_DRIVER", { ...body, text: "different message" });
    expect(changed.status).toBe(409);
    expect(changed.body.errors.code).toBe("CHAT_MESSAGE_ID_REUSED");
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
    for (let i = 0; i < 19; i += 1) expect((await s.customer.send("CUSTOMER_SHOP", message(`m${i}`))).status).toBe(201);
    const contenders = [message("first contender"), message("second contender")];
    const concurrent = await Promise.all(contenders.map((body) => s.customer.send("CUSTOMER_SHOP", body)));
    expect(concurrent.map(({ status }) => status).sort()).toEqual([201, 429]);
    const winningBody = contenders[concurrent.findIndex(({ status }) => status === 201)]!;
    expect((await s.customer.send("CUSTOMER_SHOP", winningBody)).status).toBe(201);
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

describe("photos in the chat", () => {
  let jpeg: Buffer;
  beforeEach(async () => {
    jpeg ??= await sharp({ create: { width: 24, height: 24, channels: 3, background: "white" } }).jpeg().toBuffer();
    let count = 0;
    cloud.upload.mockReset().mockImplementation(async () => ({ url: `https://photos.test/chat-${uniqueSuffix()}-${(count += 1)}.jpg` }));
    cloud.remove.mockReset().mockResolvedValue(true);
  });

  it("goes from any side to the other, once, also when sent again", async () => {
    const s = await setup();
    const driver = s.asDriver(s.driver!.token);
    const room = (await s.customer.list()).find((chat) => chat.kind === "CUSTOMER_DRIVER")!.room;

    const sent = await driver.photo(room, "photo-message-1", jpeg);
    expect([sent.status, sent.body.data.body, Boolean(sent.body.data.photoUrl)]).toEqual([201, "Photo", true]);
    const again = await driver.photo(room, "photo-message-1", jpeg);
    expect([again.status, again.body.data.id]).toEqual([201, sent.body.data.id]);
    expect(cloud.upload).toHaveBeenCalledTimes(1);
    expect(cloud.upload.mock.calls[0]![0]).toMatchObject({ chatPhoto: true, ownerId: s.id });

    expect((await s.customer.photoJson("CUSTOMER_SHOP", "photo-message-2", jpeg)).status).toBe(201);
    expect((await s.shop.photo("SHOP_DRIVER", "photo-message-3", jpeg)).status).toBe(201);
    const read = await s.customer.read(room);
    expect(read.body.data.messages).toEqual([expect.objectContaining({ body: "Photo", mine: false, photoUrl: sent.body.data.photoUrl })]);
  });

  it("keeps one message and one photo when both tries arrive together", async () => {
    const s = await setup({ withDriver: false });
    const both = await Promise.all([s.shop.photo("CUSTOMER_SHOP", "photo-together", jpeg), s.shop.photo("CUSTOMER_SHOP", "photo-together", jpeg)]);
    expect(both.map((answer) => answer.status)).toEqual([201, 201]);
    expect(both[0]!.body.data.id).toBe(both[1]!.body.data.id);
    expect((await s.shop.read("CUSTOMER_SHOP")).body.data.messages).toHaveLength(1);
    await vi.waitFor(() => expect(cloud.remove).toHaveBeenCalledTimes(cloud.upload.mock.calls.length - 1));
  });

  it("refuses what is no photo, a closed chat and people from outside, before storing anything", async () => {
    const s = await setup();
    const stranger = await setup();
    expect((await s.shop.photo("CUSTOMER_SHOP", "photo-refused-1", Buffer.from("not a photo"))).status).toBe(400);
    expect((await s.shop.photoJson("CUSTOMER_SHOP", "photo-refused-2", Buffer.alloc(0))).status).toBe(400);
    expect((await s.asDriver(stranger.driver!.token).photo("SHOP_DRIVER", "photo-refused-3", jpeg)).status).toBe(404);
    await s.shop.send("CUSTOMER_SHOP", { clientMessageId: "words-not-photo", text: "Photo" });
    expect((await s.shop.photo("CUSTOMER_SHOP", "words-not-photo", jpeg)).status).toBe(409);
    await prisma.salesOrder.update({ where: { id: s.id }, data: { status: "CANCELLED" } });
    const closed = await s.shop.photo("CUSTOMER_SHOP", "photo-refused-4", jpeg);
    expect([closed.status, closed.body.errors?.code]).toEqual([409, "CHAT_CLOSED"]);
    expect(cloud.upload).not.toHaveBeenCalled();
  });

  it("shows a reported photo to NearCart, and deletes old photos unless a report or a case is open", async () => {
    const s = await setup({ withDriver: false });
    const { id, photoUrl } = (await s.shop.photo("CUSTOMER_SHOP", "photo-reported", jpeg)).body.data;
    expect((await s.customer.report("CUSTOMER_SHOP", id, "Rude picture")).status).toBe(201);
    const admin = { Authorization: `Bearer ${s.token}` };
    const inbox = await request(app).get("/api/platform/chat-reports").set(admin);
    const report = inbox.body.data.items.find((item: { message: { id: string } }) => item.message.id === id);
    expect(report.message.photoUrl).toBe(photoUrl);

    await prisma.salesOrder.update({ where: { id: s.id }, data: { status: "DELIVERED", deliveredAt: new Date() } });
    const later = new Date(Date.now() + 91 * 24 * HOUR);
    const row = () => prisma.orderChatMessage.findUniqueOrThrow({ where: { id } });
    await deleteOldChatPhotos(later);
    expect((await row()).photoUrl).toBeTruthy();
    await request(app).post(`/api/platform/chat-reports/${report.id}/review`).set(admin);
    await deleteOldChatPhotos();
    expect((await row()).photoUrl).toBeTruthy();
    await deleteOldChatPhotos(later);
    expect(await row()).toMatchObject({ photoUrl: null, body: "Photo (no longer kept)" });
  });
});
