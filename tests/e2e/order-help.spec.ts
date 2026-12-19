/**
 * "Get help" with an order (owner's decisions 2026-12-19): the shop answers first, NearCart after
 * 24 h or when the customer isn't satisfied, paying back is outside the app, 48 h for items.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

const push = vi.hoisted(() => ({ staff: vi.fn(), admins: vi.fn(), event: vi.fn() }));
vi.mock("../../src/services/push-notification.service", async (original) => ({
  ...(await original<object>()),
  sendPushToOrgStaff: push.staff,
  sendPushToAdmins: push.admins,
}));
vi.mock("../../src/services/order-event-webhook.service", async (original) => ({
  ...(await original<object>()),
  notifyOrderEvent: push.event,
}));

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { sweepOrderCases } from "../../src/modules/order-help/order-help.service";
import { getSuperAdminToken } from "../helpers/auth";
import { createOrgWithGeoBranch, createTestVariant } from "../helpers/catalog";
import { setupVerifiedDriver } from "../helpers/driver";
import { uniqueSuffix } from "../helpers/ids";

const INTERNAL = { "x-internal-service-token": process.env.MARKETPLACE_INTERNAL_TOKEN! };
const HOUR = 60 * 60_000;
let area = 0;
let n = 0;
const id = () => `help-${uniqueSuffix()}-${(n += 1)}`;

async function setup(status: "PENDING" | "CONFIRMED" | "DELIVERED" = "DELIVERED") {
  area += 1;
  const at = { latitude: 16.3, longitude: 74.1 + area * 0.5 };
  const token = await getSuperAdminToken();
  const { organizationId, branchId } = await createOrgWithGeoBranch(token, at);
  const variant = await createTestVariant(token, organizationId);
  const externalOrderId = `nc-help-${uniqueSuffix()}`;
  const base = `/api/internal/marketplace/organizations/${organizationId}/sales-orders`;
  const created = await request(app).post(base).set(INTERNAL).send({
    branchId, externalOrderId,
    customer: { name: "Diya", phone: `9${Math.floor(100000000 + Math.random() * 899999999)}`, addressLine: "1 Help Street", ...at },
    items: [{ inventoryProductId: variant.productId, inventoryVariantId: null, quantity: 3, unitPrice: 25 }],
  });
  expect(created.status).toBe(201);
  const orderId = created.body.data.salesOrderId as string;
  await prisma.salesOrder.update({ where: { id: orderId }, data: { status, deliveredAt: status === "DELIVERED" ? new Date() : null } });
  const item = (await prisma.salesOrderItem.findFirstOrThrow({ where: { salesOrderId: orderId } })).id;
  const help = `${base}/by-external/${externalOrderId}/help`;
  const staff = { Authorization: `Bearer ${token}`, "x-organization-id": organizationId };
  Object.values(push).forEach((fn) => fn.mockClear());

  const desk = (path: string) => ({
    list: async (open = true) => (await request(app).get(`${path}?open=${open}`).set(staff)).body.data as { waiting: number; items: Array<Record<string, any>> },
    get: (caseId: string) => request(app).get(`${path}/${caseId}`).set(staff),
    say: (caseId: string, text: string, clientId = id()) => request(app).post(`${path}/${caseId}/messages`).set(staff).send({ clientId, text }),
    decide: (caseId: string, paybackAmount: number, note = "") => request(app).post(`${path}/${caseId}/decide`).set(staff).send({ paybackAmount, note }),
  });
  return {
    orderId, item, organizationId, branchId, token, at, staff,
    help: async () => (await request(app).get(help).set(INTERNAL)).body.data,
    report: (kind: string, body: object = {}) =>
      request(app).post(`${help}/cases`).set(INTERNAL).send({ clientRequestId: id(), kind, text: "Please look", ...body }),
    missing: (quantity: number, body: object = {}) =>
      request(app).post(`${help}/cases`).set(INTERNAL).send({ clientRequestId: id(), kind: "MISSING_ITEMS", items: [{ id: item, quantity }], ...body }),
    customer: {
      say: (caseId: string, text: string) => request(app).post(`${help}/cases/${caseId}/messages`).set(INTERNAL).send({ clientId: id(), text }),
      accept: (caseId: string) => request(app).post(`${help}/cases/${caseId}/accept`).set(INTERNAL),
      askNearcart: (caseId: string, text?: string) => request(app).post(`${help}/cases/${caseId}/ask-nearcart`).set(INTERNAL).send({ text }),
    },
    shop: desk("/api/order-cases"),
    admin: desk("/api/platform/order-cases"),
  };
}
const kinds = (help: { topics: Array<{ kind: string }> }) => help.topics.map((topic) => topic.kind);

beforeEach(() => Object.values(push).forEach((fn) => fn.mockReset().mockResolvedValue(undefined)));

describe("order help", () => {
  it("missing items: the shop pays back, the customer confirms", async () => {
    const s = await setup();
    const sent = await s.missing(2, { text: "Two are missing", photos: ["https://example.com/a.jpg"] });
    expect(sent.status).toBe(201);
    const caseId = sent.body.data.id;
    expect(sent.body.data).toMatchObject({ status: "WAITING_SHOP", items: [{ quantity: 2, unitPrice: 25 }], actions: { accept: false, toAdmin: false } });
    expect(push.staff).toHaveBeenCalledTimes(1);
    expect(push.admins).not.toHaveBeenCalled();

    const { waiting, items } = await s.shop.list();
    expect([waiting, items.length]).toEqual([1, 1]);
    expect(items[0]).toMatchObject({ myTurn: true, photos: ["https://example.com/a.jpg"], order: { itemsTotal: 50, paybackLimit: 75, customer: { name: "Diya" } } });
    // The customer learns nothing about the shop's side of the order.
    expect((await s.help()).cases[0].order).not.toHaveProperty("customer");

    expect((await s.shop.decide(caseId, 76)).status).toBe(400);
    expect((await s.shop.decide(caseId, 0)).status).toBe(400); // "no" needs a reason
    expect((await s.shop.decide(caseId, 60, "By UPI today")).status).toBe(200);
    expect(push.event).toHaveBeenCalledWith(expect.objectContaining({ eventType: "CASE_UPDATE", orderCase: { id: caseId, fromShop: true } }));
    expect((await s.shop.decide(caseId, 30)).status).toBe(409); // answered already

    const [mine] = (await s.help()).cases;
    expect(mine).toMatchObject({ status: "WAITING_CUSTOMER", decision: { paybackAmount: 60, note: "By UPI today", payer: "SHOP" }, actions: { accept: true, toAdmin: true } });
    expect((await s.customer.accept(caseId)).body.data.status).toBe("CLOSED");
    expect((await s.customer.accept(caseId)).status).toBe(200); // pressed twice
    expect((await s.shop.list(false)).items).toHaveLength(1);
    expect((await prisma.orderCaseEvent.findMany({ where: { caseId }, orderBy: { createdAt: "asc" } })).map((event) => event.type)).toEqual(["PAYBACK", "CONFIRMED"]);
  });

  it("not satisfied: NearCart decides, and the shop hears it", async () => {
    const s = await setup();
    const caseId = (await s.missing(1)).body.data.id;
    expect((await s.customer.askNearcart(caseId)).status).toBe(409); // the shop has 24 h
    expect((await s.admin.decide(caseId, 30)).status).toBe(409); // not NearCart's turn yet
    await s.shop.decide(caseId, 0, "We packed all three");
    expect((await s.customer.askNearcart(caseId, "Only two arrived")).body.data.status).toBe("WAITING_ADMIN");
    expect((await s.customer.askNearcart(caseId)).status).toBe(200); // pressed twice
    expect(push.admins).toHaveBeenCalledTimes(1);
    expect((await s.shop.decide(caseId, 30)).status).toBe(409); // out of the shop's hands
    expect((await s.shop.get(caseId)).body.data.actions.decide).toBe(false);

    push.staff.mockClear();
    const decided = await s.admin.decide(caseId, 30, "The photo shows two");
    expect(decided.body.data).toMatchObject({ status: "WAITING_CUSTOMER", decision: { by: "ADMIN", paybackAmount: 30, payer: "SHOP" } });
    expect(push.staff).toHaveBeenCalledTimes(1);
    await s.customer.accept(caseId);

    // Closed, but the money never came: it can come back for 7 days.
    expect((await s.help()).cases[0].actions).toMatchObject({ message: false, toAdmin: true });
    expect((await s.customer.askNearcart(caseId, "Nothing came")).body.data.status).toBe("WAITING_ADMIN");
    await s.admin.decide(caseId, 0, "Paid on Monday");
    await s.customer.accept(caseId);
    await prisma.orderCase.update({ where: { id: caseId }, data: { closedAt: new Date(Date.now() - 8 * 24 * HOUR) } });
    expect((await s.customer.askNearcart(caseId)).status).toBe(409);
  });

  it("driver problems and missing deliveries go straight to NearCart, hidden from the shop", async () => {
    const s = await setup();
    for (const kind of ["NOT_RECEIVED", "DRIVER_PROBLEM"]) {
      const sent = await s.report(kind);
      expect(sent.body.data.status).toBe("WAITING_ADMIN");
      expect((await s.shop.get(sent.body.data.id)).status).toBe(404);
      expect((await s.shop.decide(sent.body.data.id, 10)).status).toBe(404);
      expect((await s.admin.get(sent.body.data.id)).body.data.order).toHaveProperty("deliveryPhotos");
    }
    expect((await s.shop.list()).items).toEqual([]);
    expect(push.staff).not.toHaveBeenCalled();
    expect(push.admins).toHaveBeenCalledTimes(2);
    // One open report per problem.
    expect((await s.report("NOT_RECEIVED")).status).toBe(409);
    expect(kinds(await s.help())).not.toContain("NOT_RECEIVED");
  });

  it("the same report sent twice is one, and nobody can report more than they ordered", async () => {
    const s = await setup();
    const same = { clientRequestId: id(), kind: "MISSING_ITEMS", items: [{ id: s.item, quantity: 1 }] };
    const twice = await Promise.all([s.report("MISSING_ITEMS", same), s.report("MISSING_ITEMS", same)]);
    expect(twice.map((reply) => reply.status)).toEqual([201, 201]);
    expect(new Set(twice.map((reply) => reply.body.data.id)).size).toBe(1);

    expect((await s.missing(3)).status).toBe(409);
    // Two different reports at the same moment for the last two packets.
    const race = await Promise.all([s.missing(2), s.report("DAMAGED_ITEMS", { items: [{ id: s.item, quantity: 2 }] })]);
    expect(race.map((reply) => reply.status).sort()).toEqual([201, 409]);
    const help = await s.help();
    expect(help.items).toEqual([]);
    expect(kinds(help)).not.toContain("MISSING_ITEMS");

    expect((await s.report("WRONG_ITEMS", { items: [] })).status).toBe(400);
    expect((await s.report("WRONG_ITEMS", { items: [{ id: "someone-elses", quantity: 1 }] })).status).toBe(400);
    expect((await s.report("OTHER", { text: "" })).status).toBe(400);
  });

  it("items can be reported for 48 hours, other problems for 30 days", async () => {
    const s = await setup();
    const ago = (hours: number) => prisma.salesOrder.update({ where: { id: s.orderId }, data: { deliveredAt: new Date(Date.now() - hours * HOUR) } });
    await ago(47.9);
    expect(kinds(await s.help())).toContain("MISSING_ITEMS");
    await ago(48.1);
    expect(kinds(await s.help())).toEqual(["NOT_RECEIVED", "DRIVER_PROBLEM", "PAYMENT", "OTHER"]);
    expect((await s.missing(1)).body).toMatchObject({ message: "Items can be reported for 48 hours after delivery" });
    await ago(31 * 24);
    expect(kinds(await s.help())).toEqual([]);
    expect((await s.report("OTHER")).status).toBe(409);
  });

  it("a silent shop hands over after 24 h; a question restarts that once", async () => {
    await prisma.orderCase.deleteMany(); // the sweep looks at every shop
    const s = await setup();
    const caseId = (await s.missing(1)).body.data.id;
    const later = (hours: number) => sweepOrderCases(new Date(Date.now() + hours * HOUR));
    const status = async () => (await prisma.orderCase.findUniqueOrThrow({ where: { id: caseId } })).status;
    await later(23.9);
    expect(await status()).toBe("WAITING_SHOP");

    await prisma.orderCase.update({ where: { id: caseId }, data: { shopAnswerBy: new Date(Date.now() + HOUR) } });
    await s.shop.say(caseId, "Which bag was it?");
    await later(2);
    expect(await status()).toBe("WAITING_SHOP");
    expect((await s.help()).cases[0].actions.toAdmin).toBe(true); // the shop has spoken
    await s.shop.say(caseId, "Hello?");
    await later(24.1);
    expect(await status()).toBe("WAITING_ADMIN");
    expect(push.admins).toHaveBeenCalledTimes(1);

    await s.admin.decide(caseId, 30);
    await later(6 * 24);
    expect(await status()).toBe("WAITING_CUSTOMER");
    await later(7 * 24 + 1);
    expect(await status()).toBe("CLOSED");
  });

  it("before delivery: answers on the spot, and a late order can't wait a day", async () => {
    const s = await setup("PENDING");
    let help = await s.help();
    expect(help.answers.map((answer: { id: string }) => answer.id)).toEqual(["WHERE", "CANCEL"]);
    expect(kinds(help)).toEqual(["OTHER"]);
    expect((await s.missing(1)).status).toBe(409); // nothing delivered yet

    await prisma.salesOrder.update({ where: { id: s.orderId }, data: { status: "CONFIRMED" } });
    help = await s.help();
    expect(help.answers[0].text).toContain("packing");
    const late = (await s.report("LATE", { text: "" })).body.data;
    expect(late.status).toBe("WAITING_SHOP");
    expect(new Date(late.shopAnswerBy).getTime() - Date.now()).toBeLessThanOrEqual(30 * 60_000);

    const driver = await setupVerifiedDriver(s.token, s.at);
    await prisma.salesOrder.update({ where: { id: s.orderId }, data: { status: "OUT_FOR_DELIVERY", assignedDriverId: driver.driverId, assignedAt: new Date(), pickedUpAt: new Date() } });
    await prisma.orderCase.deleteMany({ where: { salesOrderId: s.orderId } });
    help = await s.help();
    expect(help.answers.map((answer: { id: string; chat: string }) => [answer.id, answer.chat])).toEqual([["WHERE", "DRIVER"], ["FIND_ME", "DRIVER"]]);
    expect((await s.report("LATE")).body.data.status).toBe("WAITING_ADMIN"); // the shop can't speed this up
  });

  it("messages: once each, to the right side, never after closing", async () => {
    const s = await setup();
    const caseId = (await s.missing(1)).body.data.id;
    const clientId = id();
    await s.shop.say(caseId, "Which one?", clientId);
    const again = await s.shop.say(caseId, "Which one?", clientId);
    expect(again.body.data.events).toHaveLength(1);
    expect(push.event).toHaveBeenCalledTimes(1);
    push.staff.mockClear();
    const reply = await s.customer.say(caseId, "The blue one");
    expect(reply.body.data.events.map((event: { authorName: string | null }) => event.authorName)).toEqual([null, null]);
    expect(push.staff).toHaveBeenCalledTimes(1);
    await s.shop.decide(caseId, 30);
    await s.customer.accept(caseId);
    expect((await s.customer.say(caseId, "One more thing")).status).toBe(409);
  });

  it("other shops, other orders and other branches see nothing", async () => {
    const [a, b] = [await setup(), await setup()];
    const caseId = (await a.missing(1)).body.data.id;
    expect((await b.shop.get(caseId)).status).toBe(404);
    expect((await b.customer.accept(caseId)).status).toBe(404);
    expect((await b.customer.say(caseId, "hi")).status).toBe(404);
    expect((await request(app).get("/api/order-cases")).status).toBe(401);
    expect((await request(app).get("/api/platform/order-cases")).status).toBe(401);
    const { listCases, getCase } = await import("../../src/modules/order-help/order-help.service");
    const viewer = { side: "SHOP" as const, organizationId: a.organizationId, userId: "x", branchAccess: { scope: "SELECTED", branchIds: ["another"] } };
    expect((await listCases(viewer, true)).items).toEqual([]);
    await expect(getCase(viewer, caseId)).rejects.toMatchObject({ statusCode: 403 });
  });

  it("several paybacks together never exceed the order", async () => {
    const s = await setup();
    const first = (await s.missing(1)).body.data.id;
    const second = (await s.report("DAMAGED_ITEMS", { items: [{ id: s.item, quantity: 1 }] })).body.data.id;
    expect((await s.shop.decide(first, 60)).status).toBe(200);
    expect((await s.shop.decide(second, 16)).body.message).toContain("₹15");
    expect((await s.shop.decide(second, 15)).status).toBe(200);
  });

  it("two answers given at the same moment can't pay back more than the order cost", async () => {
    const s = await setup();
    const reports = [(await s.missing(1)).body.data.id, (await s.missing(1)).body.data.id, (await s.missing(1)).body.data.id];
    const answers = await Promise.all(reports.map((caseId) => s.shop.decide(caseId, 40)));
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 400, 400]);
    // The refused ones are untouched and can still be answered.
    const { items } = await s.shop.list();
    expect(items.filter((item) => item.myTurn)).toHaveLength(2);
    expect(await prisma.orderCaseEvent.count({ where: { caseId: { in: reports } } })).toBe(1);
  });
});
