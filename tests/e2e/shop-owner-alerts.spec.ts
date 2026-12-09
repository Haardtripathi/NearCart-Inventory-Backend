// Shop-owner alerts: how an auto-cancel is reported to NearCart, the pre-deadline warning to the
// branch's managers, low-stock pushes only after the stock movement commits, and the alerts
// history narrowed to the caller's branches.
import bcrypt from "bcrypt";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/config/prisma";
import {
  resetConfirmationDeadlineWarnings,
  sendConfirmationDeadlineWarnings,
  sweepExpiredPendingOrders,
} from "../../src/jobs/order-confirmation-sweep";
import { recordNotificationLog } from "../../src/modules/notifications/notifications.service";
import { getSuperAdminToken } from "../helpers/auth";
import { createOrgWithGeoBranch, createSalesOrder, createTestVariant } from "../helpers/catalog";
import { uniqueSuffix } from "../helpers/ids";

// Dedicated to this file. Shillong.
const ORIGIN = { latitude: 25.5788, longitude: 91.8933 };

type Role = "ORG_ADMIN" | "MANAGER" | "STAFF";

async function addMember(
  organizationId: string,
  role: Role,
  branchAccess?: { scope: "ALL" | "SELECTED"; branchIds: string[] },
) {
  const suffix = uniqueSuffix();
  const password = "MemberPass123!";
  const user = await prisma.user.create({
    data: {
      fullName: `Member ${suffix}`,
      email: `alerts-${suffix}@nearcart-inventory.test`,
      passwordHash: await bcrypt.hash(password, 4),
      emailVerified: true,
      isActive: true,
    },
  });
  await prisma.organizationMembership.create({
    data: {
      userId: user.id,
      organizationId,
      role,
      status: "ACTIVE",
      isDefault: true,
      acceptedAt: new Date(),
      ...(branchAccess ? { branchAccess } : {}),
    },
  });
  const pushToken = `ExponentPushToken[${role}-${suffix}]`;
  await prisma.deviceToken.create({ data: { ownerType: "USER", ownerId: user.id, expoPushToken: pushToken } });
  return { userId: user.id, email: user.email, password, pushToken };
}

async function login(email: string, password: string) {
  const response = await request(app).post("/api/auth/login").send({ email, password });
  expect(response.status).toBe(200);
  return response.body.data.token as string;
}

interface CapturedCall {
  url: string;
  body: unknown;
}

/** Captures every outbound fetch (Expo pushes and NearCart webhooks alike) and answers 200. */
function captureFetch() {
  const calls: CapturedCall[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const body = JSON.parse(String(init?.body ?? "null")) as unknown;
    calls.push({ url: String(url), body });
    const answer = Array.isArray(body) ? { data: body.map(() => ({ status: "ok" })) } : { ok: true };
    return new Response(JSON.stringify(answer), { status: 200 });
  });
  const pushes = () =>
    calls
      .filter((call) => call.url.includes("exp.host"))
      .flatMap((call) => call.body as Array<{ to: string; title: string; body: string; data?: Record<string, string> }>);
  return { calls, pushes };
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 100));
}

const originalNearCartUrl = env.NEARCART_SERVICE_URL;
const originalToken = env.MARKETPLACE_INTERNAL_TOKEN;

beforeEach(() => {
  resetConfirmationDeadlineWarnings();
});

afterEach(() => {
  vi.restoreAllMocks();
  env.NEARCART_SERVICE_URL = originalNearCartUrl;
  env.MARKETPLACE_INTERNAL_TOKEN = originalToken;
});

describe("shop-owner alerts", () => {
  it("an order the shop never confirmed reaches NearCart as AUTO_CANCELLED; a staff reject stays REJECTED", async () => {
    env.NEARCART_SERVICE_URL = "http://nearcart.test";
    env.MARKETPLACE_INTERNAL_TOKEN = "test-internal-token";

    const adminToken = await getSuperAdminToken();
    const { organizationId, branchId } = await createOrgWithGeoBranch(adminToken, ORIGIN, "AutoCancel Org");
    const variant = await createTestVariant(adminToken, organizationId);

    const overdueId = await createSalesOrder(adminToken, organizationId, branchId, variant);
    const rejectedId = await createSalesOrder(adminToken, organizationId, branchId, variant);
    const overdueExternal = `nc-auto-${uniqueSuffix()}`;
    const rejectedExternal = `nc-rej-${uniqueSuffix()}`;
    await prisma.salesOrder.update({
      where: { id: overdueId },
      data: { externalOrderId: overdueExternal, confirmationDeadlineAt: new Date(Date.now() - 60_000) },
    });
    await prisma.salesOrder.update({ where: { id: rejectedId }, data: { externalOrderId: rejectedExternal } });

    const { calls } = captureFetch();
    await sweepExpiredPendingOrders();

    const rejectResponse = await request(app)
      .post(`/api/sales-orders/${rejectedId}/reject`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("x-organization-id", organizationId)
      .send({ rejectionReason: "Out of stock" });
    expect(rejectResponse.status).toBe(200);
    await settle();

    const events = calls
      .filter((call) => call.url.startsWith("http://nearcart.test"))
      .map((call) => call.body as { externalOrderId: string; eventType: string; status: string });

    expect(events.find((event) => event.externalOrderId === overdueExternal)).toMatchObject({
      eventType: "AUTO_CANCELLED",
      status: "REJECTED",
    });
    expect(events.find((event) => event.externalOrderId === rejectedExternal)).toMatchObject({
      eventType: "REJECTED",
      status: "REJECTED",
    });
    expect((await prisma.salesOrder.findUniqueOrThrow({ where: { id: overdueId } })).status).toBe("REJECTED");
  });

  it("warns the branch's managers once, about two minutes before the auto-cancel — not STAFF, not other branches", async () => {
    const adminToken = await getSuperAdminToken();
    const { organizationId, branchId } = await createOrgWithGeoBranch(adminToken, ORIGIN, "Deadline Org");
    const otherBranch = await prisma.branch.create({ data: { organizationId, code: `B${uniqueSuffix()}`, name: "Other", type: "STORE" } });
    const variant = await createTestVariant(adminToken, organizationId);

    const owner = await addMember(organizationId, "ORG_ADMIN");
    const manager = await addMember(organizationId, "MANAGER", { scope: "SELECTED", branchIds: [branchId] });
    const otherManager = await addMember(organizationId, "MANAGER", { scope: "SELECTED", branchIds: [otherBranch.id] });
    const staff = await addMember(organizationId, "STAFF");

    const soonId = await createSalesOrder(adminToken, organizationId, branchId, variant);
    const laterId = await createSalesOrder(adminToken, organizationId, branchId, variant);
    const now = Date.now();
    await prisma.salesOrder.update({ where: { id: soonId }, data: { confirmationDeadlineAt: new Date(now + 110_000) } });
    await prisma.salesOrder.update({ where: { id: laterId }, data: { confirmationDeadlineAt: new Date(now + 6 * 60_000) } });

    const { pushes } = captureFetch();
    await sendConfirmationDeadlineWarnings(now);

    const forSoon = pushes().filter((push) => push.data?.salesOrderId === soonId);
    expect(forSoon.map((push) => push.to).sort()).toEqual([owner.pushToken, manager.pushToken].sort());
    expect(forSoon.map((push) => push.to)).not.toContain(otherManager.pushToken);
    expect(forSoon.map((push) => push.to)).not.toContain(staff.pushToken);
    expect(forSoon[0]!.body).toMatch(/cancelled automatically in about 2 minutes/);
    expect(forSoon[0]!.data).toMatchObject({ organizationId });
    expect(pushes().some((push) => push.data?.salesOrderId === laterId)).toBe(false);

    // The next tick (30 s later) still sees the order inside its window — but it was already warned.
    const before = pushes().length;
    await sendConfirmationDeadlineWarnings(now + 30_000);
    expect(pushes().filter((push) => push.data?.salesOrderId === soonId).length).toBe(forSoon.length);
    expect(pushes().length - before).toBeGreaterThanOrEqual(0);

    // A confirmed order is never warned about.
    await prisma.salesOrder.update({ where: { id: laterId }, data: { status: "CONFIRMED" } });
    await sendConfirmationDeadlineWarnings(now + 6 * 60_000 - 110_000);
    expect(pushes().some((push) => push.data?.salesOrderId === laterId)).toBe(false);
  });

  it("a sale that rolls back sends no low-stock push and leaves no alert; a committed one pushes after commit", async () => {
    const adminToken = await getSuperAdminToken();
    const { organizationId, branchId } = await createOrgWithGeoBranch(adminToken, ORIGIN, "LowStock Org");
    const owner = await addMember(organizationId, "ORG_ADMIN");

    const low = await createTestVariant(adminToken, organizationId);
    const blocked = await createTestVariant(adminToken, organizationId);
    await prisma.productVariant.update({ where: { id: low.variantId }, data: { reorderLevel: 5 } });
    await prisma.inventoryBalance.create({ data: { organizationId, branchId, productId: low.productId, variantId: low.variantId, onHand: 10 } });
    // No stock and negative stock not allowed: confirming a sale of it fails inside the transaction.
    await prisma.product.update({ where: { id: blocked.productId }, data: { allowNegativeStock: false } });

    const createResponse = await request(app)
      .post("/api/sales-orders")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("x-organization-id", organizationId)
      .send({
        branchId,
        items: [
          { productId: low.productId, variantId: low.variantId, quantity: 8 },
          { productId: blocked.productId, variantId: blocked.variantId, quantity: 1 },
        ],
      });
    expect(createResponse.status).toBe(201);
    const failingOrderId = createResponse.body.data.id as string;

    const { pushes } = captureFetch();
    const failed = await request(app)
      .post(`/api/sales-orders/${failingOrderId}/confirm`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("x-organization-id", organizationId);
    expect(failed.status).toBeGreaterThanOrEqual(400);
    await settle();

    const balanceAfterFailure = await prisma.inventoryBalance.findFirstOrThrow({ where: { branchId, variantId: low.variantId } });
    expect(balanceAfterFailure.onHand.toString()).toBe("10");
    expect(pushes().some((push) => push.title === "Low stock alert")).toBe(false);
    expect(await prisma.notificationLog.count({ where: { organizationId, type: "LOW_STOCK" } })).toBe(0);

    const okOrderId = await createSalesOrder(adminToken, organizationId, branchId, { ...low, quantity: 8 });
    const confirmed = await request(app)
      .post(`/api/sales-orders/${okOrderId}/confirm`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("x-organization-id", organizationId);
    expect(confirmed.status).toBe(200);
    await settle();

    const lowPushes = pushes().filter((push) => push.title === "Low stock alert");
    expect(lowPushes.map((push) => push.to)).toContain(owner.pushToken);
    expect(lowPushes[0]!.data).toMatchObject({ variantId: low.variantId, branchId });
    const logs = await prisma.notificationLog.findMany({ where: { organizationId, type: "LOW_STOCK" } });
    expect(logs).toHaveLength(1);
    expect(logs[0]!.data).toMatchObject({ branchId });
  });

  it("alerts history only shows a branch-restricted member their own branches' alerts", async () => {
    const adminToken = await getSuperAdminToken();
    const { organizationId, branchId } = await createOrgWithGeoBranch(adminToken, ORIGIN, "Alerts Org");
    const otherBranch = await prisma.branch.create({ data: { organizationId, code: `B${uniqueSuffix()}`, name: "Other", type: "STORE" } });
    const variant = await createTestVariant(adminToken, organizationId);

    const owner = await addMember(organizationId, "ORG_ADMIN");
    const scoped = await addMember(organizationId, "MANAGER", { scope: "SELECTED", branchIds: [branchId] });

    const ownOrderId = await createSalesOrder(adminToken, organizationId, branchId, variant);
    const otherOrderId = await createSalesOrder(adminToken, organizationId, otherBranch.id, variant);

    const mine = await recordNotificationLog(prisma, { organizationId, branchId, type: "LOW_STOCK", title: "mine", body: "b", data: { variantId: "v" } });
    // Rows written before branchId was recorded: placed through the order they name.
    const mineLegacy = await recordNotificationLog(prisma, { organizationId, type: "NEW_ORDER", title: "mine-legacy", body: "b", data: { salesOrderId: ownOrderId } });
    const theirs = await recordNotificationLog(prisma, { organizationId, branchId: otherBranch.id, type: "LOW_STOCK", title: "theirs", body: "b" });
    const theirsLegacy = await recordNotificationLog(prisma, { organizationId, type: "NEW_ORDER", title: "theirs-legacy", body: "b", data: { salesOrderId: otherOrderId } });
    // Can't be placed at all — only all-branch members see it.
    const unplaced = await recordNotificationLog(prisma, { organizationId, type: "LOW_STOCK", title: "unplaced", body: "b", data: { variantId: "v" } });

    const scopedToken = await login(scoped.email, scoped.password);
    const ownerToken = await login(owner.email, owner.password);
    const asScoped = (req: request.Test) => req.set("Authorization", `Bearer ${scopedToken}`).set("x-organization-id", organizationId);
    const asOwner = (req: request.Test) => req.set("Authorization", `Bearer ${ownerToken}`).set("x-organization-id", organizationId);

    const scopedList = await asScoped(request(app).get("/api/notifications"));
    expect(scopedList.status).toBe(200);
    expect(scopedList.body.data.items.map((row: { title: string }) => row.title).sort()).toEqual(["mine", "mine-legacy"]);
    expect(scopedList.body.data.unreadCount).toBe(2);
    expect(scopedList.body.data.pagination.totalItems).toBe(2);

    const paged = await asScoped(request(app).get("/api/notifications").query({ limit: 1, page: 2 }));
    expect(paged.body.data.items).toHaveLength(1);
    expect(paged.body.data.pagination.totalPages).toBe(2);

    const typed = await asScoped(request(app).get("/api/notifications").query({ type: "NEW_ORDER" }));
    expect(typed.body.data.items.map((row: { id: string }) => row.id)).toEqual([mineLegacy.id]);

    expect((await asScoped(request(app).patch(`/api/notifications/${theirs.id}/read`))).status).toBe(404);
    expect((await asScoped(request(app).patch(`/api/notifications/${mine.id}/read`))).status).toBe(200);

    const readAll = await asScoped(request(app).patch("/api/notifications/read-all"));
    expect(readAll.body.data.updatedCount).toBe(1);
    expect((await prisma.notificationLog.findUniqueOrThrow({ where: { id: theirsLegacy.id } })).readAt).toBeNull();
    expect((await prisma.notificationLog.findUniqueOrThrow({ where: { id: unplaced.id } })).readAt).toBeNull();

    const ownerList = await asOwner(request(app).get("/api/notifications"));
    expect(ownerList.body.data.items).toHaveLength(5);
    expect(ownerList.body.data.unreadCount).toBe(3);
  });
});
