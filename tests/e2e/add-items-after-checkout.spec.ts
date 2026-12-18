/**
 * "Add more items" right after checkout: the shop has to wait while the customer is choosing, the
 * additions land on the same order exactly once, and nobody is ever stuck if the customer leaves.
 */
import { describe, expect, it } from "vitest";
import request from "supertest";

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { sweepExpiredPendingOrders } from "../../src/jobs/order-confirmation-sweep";
import { releaseExpiredAddItems } from "../../src/modules/sales-orders/add-items.service";
import { getSuperAdminToken } from "../helpers/auth";
import { createOrgWithGeoBranch, createTestVariant } from "../helpers/catalog";
import { uniqueSuffix } from "../helpers/ids";

const INTERNAL_TOKEN = process.env.MARKETPLACE_INTERNAL_TOKEN!;
const PRICE = 25;

async function setup() {
  const token = await getSuperAdminToken();
  const { organizationId, branchId } = await createOrgWithGeoBranch(token, { latitude: 21.17, longitude: 72.83 });
  const milk = await createTestVariant(token, organizationId);
  const bread = await createTestVariant(token, organizationId);
  const externalOrderId = `nc-add-${uniqueSuffix()}`;
  const base = `/api/internal/marketplace/organizations/${organizationId}/sales-orders`;
  const bridge = (body: object) =>
    request(app).post(`${base}/by-external/${externalOrderId}/add-items`).set("x-internal-service-token", INTERNAL_TOKEN).send(body);
  const staff = (method: "post" | "patch" | "get", path = "") =>
    request(app)[method](`/api/sales-orders/${orderId}${path}`).set("Authorization", `Bearer ${token}`).set("x-organization-id", organizationId);

  const push = await request(app).post(base).set("x-internal-service-token", INTERNAL_TOKEN).send({
    branchId,
    externalOrderId,
    customer: { name: "Forgetful", phone: `9${Math.floor(100000000 + Math.random() * 899999999)}`, addressLine: "1 Add Street", latitude: 21.171, longitude: 72.831 },
    items: [{ inventoryProductId: milk.productId, inventoryVariantId: null, quantity: 2, unitPrice: PRICE }],
    payment: { method: "COD", status: "PENDING", itemTotal: 50, deliveryFee: 20, discountTotal: 0, amountPayable: 70, currency: "INR" },
  });
  expect(push.status).toBe(201);
  const orderId = push.body.data.salesOrderId as string;
  const line = (variant: { productId: string }, quantity: number, unitPrice = PRICE) => ({
    itemId: `item-${uniqueSuffix()}`, inventoryProductId: variant.productId, inventoryVariantId: null, quantity, unitPrice, display: { name: "Bread" },
  });
  const read = () => prisma.salesOrder.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
  return { orderId, organizationId, bridge, staff, milk, bread, line, read };
}

describe("add items after checkout", () => {
  it("the shop waits, then gets one order with the additions and the new amount", async () => {
    const s = await setup();
    const before = await s.read();
    const started = await s.bridge({ action: "start" });
    expect(started.status).toBe(200);
    expect(started.body.data.addItems.state).toBe("OPEN");

    const seen = await s.staff("get");
    expect(seen.body.data.addingItems.secondsLeft).toBeGreaterThan(290);

    const confirm = await s.staff("post", "/confirm");
    expect(confirm.status).toBe(409);
    expect(confirm.body.message).toMatch(/customer is adding/i);

    // 1 more milk joins the milk line, bread is a new line.
    const added = await s.bridge({ action: "add", requestId: "req-add-0001", lines: [s.line(s.milk, 1), s.line(s.bread, 2)] });
    expect(added.status).toBe(200);
    expect(added.body.data.addItems).toMatchObject({ state: "ADDED", addedTotal: 75 });

    const order = await s.read();
    expect(order.items.map((item) => Number(item.quantity)).sort()).toEqual([2, 3]);
    expect(Number(order.total)).toBe(125);
    expect((order.deliveryAddress as { payment: unknown }).payment).toMatchObject({ itemTotal: 125, deliveryFee: 20, amountPayable: 145 });
    // The shop's time to accept was paused, not used up.
    expect(order.confirmationDeadlineAt!.getTime()).toBeGreaterThan(before.confirmationDeadlineAt!.getTime() - 5000);

    const confirmed = await s.staff("post", "/confirm");
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.data.amountToCollect).toBe(145);
    expect(confirmed.body.data.addedItems).toHaveLength(2);
    const ledger = await prisma.inventoryLedger.findMany({ where: { referenceId: s.orderId } });
    expect(ledger.reduce((sum, row) => sum + Math.abs(Number(row.quantityDelta)), 0)).toBe(5);
  });

  it("the same request twice, also at the same moment, adds once", async () => {
    const s = await setup();
    await s.bridge({ action: "start" });
    const body = { action: "add", requestId: "req-add-0002", lines: [s.line(s.bread, 1)] };
    const replies = await Promise.all([s.bridge(body), s.bridge(body), s.bridge(body)]);
    expect(replies.map((reply) => reply.status)).toEqual([200, 200, 200]);
    const order = await s.read();
    expect(order.items).toHaveLength(2);
    expect(Number(order.total)).toBe(75);

    const again = await s.bridge({ action: "add", requestId: "req-add-other", lines: [s.line(s.bread, 1)] });
    expect(again.status).toBe(409);
    expect(again.body.errors.code).toBe("ALREADY_USED");
    expect((await s.bridge({ action: "start" })).body.errors.code).toBe("ALREADY_USED");
  });

  it("accept and 'add more' at the same moment: exactly one wins", async () => {
    const s = await setup();
    const [start, confirm] = await Promise.all([s.bridge({ action: "start" }), s.staff("post", "/confirm")]);
    expect([start.status, confirm.status].sort()).toEqual([200, 409]);
    const order = await s.read();
    expect(order.status).toBe(confirm.status === 200 ? "CONFIRMED" : "PENDING");
  });

  it("too late once the shop accepted", async () => {
    const s = await setup();
    expect((await s.staff("post", "/confirm")).status).toBe(200);
    const start = await s.bridge({ action: "start" });
    expect(start.status).toBe(409);
    expect(start.body.errors).toMatchObject({ code: "SHOP_STARTED", status: "CONFIRMED" });
  });

  it("changing their mind frees the shop at once", async () => {
    const s = await setup();
    await s.bridge({ action: "start" });
    expect((await s.bridge({ action: "cancel" })).body.data.addItems.state).toBe("CLOSED");
    expect((await s.bridge({ action: "cancel" })).status).toBe(200);
    expect((await s.staff("post", "/confirm")).status).toBe(200);
    expect(Number((await s.read()).total)).toBe(50);
  });

  it("a customer who leaves: the wait ends by itself and the order is not auto-cancelled", async () => {
    const s = await setup();
    await prisma.salesOrder.update({ where: { id: s.orderId }, data: { confirmationDeadlineAt: new Date(Date.now() + 30_000) } });
    await s.bridge({ action: "start" });
    // The shop had 30 s left. Those 30 s pass while the customer is still choosing.
    const held = await s.read();
    expect(held.confirmationDeadlineAt!.getTime()).toBeGreaterThan(held.addItemsUntil!.getTime());

    await prisma.salesOrder.update({ where: { id: s.orderId }, data: { addItemsUntil: new Date(Date.now() - 1000) } });
    const late = await s.bridge({ action: "add", requestId: "req-add-late", lines: [s.line(s.bread, 1)] });
    expect(late.body.errors.code).toBe("TIME_UP");

    expect((await releaseExpiredAddItems()).released).toBeGreaterThanOrEqual(1);
    await sweepExpiredPendingOrders();
    const after = await s.read();
    expect(after).toMatchObject({ status: "PENDING", addItemsUntil: null });
    expect(after.confirmationDeadlineAt!.getTime()).toBeGreaterThan(Date.now() + 60_000);
    expect((await s.staff("post", "/confirm")).status).toBe(200);
  });

  it("the shop can accept the moment the time is up, without waiting for the job", async () => {
    const s = await setup();
    await s.bridge({ action: "start" });
    await prisma.salesOrder.update({ where: { id: s.orderId }, data: { addItemsUntil: new Date(Date.now() - 1) } });
    expect((await s.staff("post", "/confirm")).status).toBe(200);
  });

  it("the shop can still reject, and can't edit or cut the order meanwhile", async () => {
    const s = await setup();
    await s.bridge({ action: "start" });
    const item = (await s.read()).items[0]!;
    const propose = await s.staff("post", "/propose-partial").send({ items: [{ salesOrderItemId: item.id, availableQuantity: 1 }] });
    expect(propose.status).toBe(409);
    const edit = await s.staff("patch").send({ notes: "x" });
    expect(edit.status).toBe(409);
    expect((await s.staff("post", "/reject").send({ rejectionReason: "Closing now" })).status).toBe(200);
    const add = await s.bridge({ action: "add", requestId: "req-add-rej1", lines: [s.line(s.bread, 1)] });
    expect(add.body.errors).toMatchObject({ code: "SHOP_STARTED", status: "REJECTED" });
    expect(Number((await s.read()).total)).toBe(50);
  });

  it("never charges a price the customer did not see, and leaves the order open to retry", async () => {
    const s = await setup();
    await s.bridge({ action: "start" });
    const wrong = await s.bridge({ action: "add", requestId: "req-add-prc1", lines: [s.line(s.bread, 1, PRICE - 5)] });
    expect(wrong.status).toBe(409);
    expect(wrong.body.errors.code).toBe("PRICE_CHANGED");
    expect((await s.bridge({ action: "add", requestId: "req-add-prc2", lines: [s.line(s.bread, 1)] })).status).toBe(200);
  });
});
