import bcrypt from "bcrypt";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { sendShopOpenReminder } from "../../src/modules/marketplace/marketplace.service";
import { resolveOrgStaffPushTokens } from "../../src/services/push-notification.service";
import { getSuperAdminToken } from "../helpers/auth";
import {
  confirmSalesOrder,
  createOrgWithGeoBranch,
  createSalesOrder,
  createTestVariant,
  markSalesOrderReady,
  setDeliveryAddressCoords,
} from "../helpers/catalog";
import { setupVerifiedDriver } from "../helpers/driver";
import { offsetCoords } from "../helpers/geo";
import { uniqueSuffix } from "../helpers/ids";

// Dedicated to this file so its drivers never match another spec's orders.
// Chandigarh.
const ORIGIN = { lat: 30.7333, lng: 76.7794 };

type Role = "ORG_ADMIN" | "MANAGER" | "STAFF";

/** A member of the org with a known password and one registered push token. */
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
      email: `member-${suffix}@nearcart-inventory.test`,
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

/** Captures what would have been sent to Expo's push API. */
function captureExpoPushes() {
  const sent: Array<{ to: string; title: string; body: string; data?: Record<string, string> }> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const messages = JSON.parse(String(init?.body ?? "[]")) as typeof sent;
    sent.push(...messages);
    return new Response(JSON.stringify({ data: messages.map(() => ({ status: "ok" })) }), { status: 200 });
  });
  return sent;
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 100));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("shop-owner flow", () => {
  it("org-staff pushes about a branch skip members limited to other branches", async () => {
    const adminToken = await getSuperAdminToken();
    const { organizationId, branchId } = await createOrgWithGeoBranch(adminToken, { latitude: ORIGIN.lat, longitude: ORIGIN.lng });
    const otherBranch = await prisma.branch.create({ data: { organizationId, code: `B${uniqueSuffix()}`, name: "Other branch", type: "STORE" } });

    const owner = await addMember(organizationId, "ORG_ADMIN");
    const here = await addMember(organizationId, "STAFF", { scope: "SELECTED", branchIds: [branchId] });
    const elsewhere = await addMember(organizationId, "STAFF", { scope: "SELECTED", branchIds: [otherBranch.id] });

    const tokens = await resolveOrgStaffPushTokens(organizationId, { branchId });
    expect(tokens.sort()).toEqual([owner.pushToken, here.pushToken].sort());
    expect(tokens).not.toContain(elsewhere.pushToken);

    // Without a branch, everyone (the old behaviour, for org-level alerts).
    expect((await resolveOrgStaffPushTokens(organizationId)).length).toBe(3);
  });

  it("the shop-open reminder goes once to each manager, naming only their unconfirmed branches", async () => {
    const adminToken = await getSuperAdminToken();
    const { organizationId, branchId } = await createOrgWithGeoBranch(adminToken, { latitude: ORIGIN.lat, longitude: ORIGIN.lng });
    const second = await prisma.branch.create({ data: { organizationId, code: `B${uniqueSuffix()}`, name: "Second branch", type: "STORE" } });

    const owner = await addMember(organizationId, "ORG_ADMIN");
    const secondManager = await addMember(organizationId, "MANAGER", { scope: "SELECTED", branchIds: [second.id] });
    const firstManager = await addMember(organizationId, "MANAGER", { scope: "SELECTED", branchIds: [branchId] });
    const staff = await addMember(organizationId, "STAFF");

    const sent = captureExpoPushes();
    // NearCart found only the second branch's shop unconfirmed.
    await sendShopOpenReminder(organizationId, { branchIds: [second.id] });
    await settle();

    const recipients = sent.map((message) => message.to).sort();
    expect(recipients).toEqual([owner.pushToken, secondManager.pushToken].sort());
    expect(recipients).not.toContain(firstManager.pushToken);
    // STAFF can't flip the switch, so the nudge isn't for them.
    expect(recipients).not.toContain(staff.pushToken);
    for (const message of sent) {
      expect(message.body).toContain("Second branch");
      expect(message.data).toMatchObject({ type: "SHOP_OPEN_REMINDER", organizationId });
    }
  });

  it("signing out removes this device's push registration", async () => {
    const adminToken = await getSuperAdminToken();
    const { organizationId } = await createOrgWithGeoBranch(adminToken, { latitude: ORIGIN.lat, longitude: ORIGIN.lng });
    const member = await addMember(organizationId, "ORG_ADMIN");
    const token = await login(member.email, member.password);

    const response = await request(app)
      .delete("/api/users/device-token")
      .set("Authorization", `Bearer ${token}`)
      .send({ expoPushToken: member.pushToken });

    expect(response.status).toBe(200);
    expect(await prisma.deviceToken.count({ where: { expoPushToken: member.pushToken } })).toBe(0);
  });

  it("marking a counter sale ready raises no 'driver auto-assignment failed' alert", async () => {
    const adminToken = await getSuperAdminToken();
    const { organizationId, branchId } = await createOrgWithGeoBranch(adminToken, { latitude: ORIGIN.lat, longitude: ORIGIN.lng });
    const { productId, variantId } = await createTestVariant(adminToken, organizationId);
    const create = await request(app)
      .post("/api/sales-orders")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("x-organization-id", organizationId)
      .send({ branchId, source: "WALK_IN", items: [{ productId, variantId, quantity: 1 }] });
    expect(create.status).toBe(201);
    const orderId = create.body.data.id as string;

    captureExpoPushes();
    await confirmSalesOrder(adminToken, organizationId, orderId);
    const ready = await markSalesOrderReady(adminToken, organizationId, orderId);
    await settle();

    expect(ready.status).toBe("READY");
    const alerts = await prisma.notificationLog.count({
      where: { organizationId, type: "ORDER_AUTOASSIGN_FAILED" },
    });
    expect(alerts).toBe(0);
  });

  it("the shop marking a driver's order delivered closes the driver's trip", async () => {
    const adminToken = await getSuperAdminToken();
    const origin = offsetCoords(ORIGIN, { north: 30, east: 0 });
    const { organizationId, branchId } = await createOrgWithGeoBranch(adminToken, { latitude: origin.lat, longitude: origin.lng });
    const { productId, variantId } = await createTestVariant(adminToken, organizationId);
    const driver = await setupVerifiedDriver(adminToken, { latitude: origin.lat, longitude: origin.lng });

    const orderId = await createSalesOrder(adminToken, organizationId, branchId, { productId, variantId });
    await confirmSalesOrder(adminToken, organizationId, orderId);
    const drop = offsetCoords(origin, { north: 1, east: 0 });
    await setDeliveryAddressCoords(orderId, { latitude: drop.lat, longitude: drop.lng });
    const ready = await markSalesOrderReady(adminToken, organizationId, orderId);
    expect(ready.assignedDriverId).toBe(driver.driverId);
    const { deliveryTripId } = await prisma.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { deliveryTripId: true } });
    expect(deliveryTripId).toBeTruthy();

    await prisma.deviceToken.create({
      data: { ownerType: "DRIVER", ownerId: driver.driverId, expoPushToken: `ExponentPushToken[drv-${uniqueSuffix()}]` },
    });
    const sent = captureExpoPushes();
    const deliver = await request(app)
      .post(`/api/sales-orders/${orderId}/deliver`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("x-organization-id", organizationId);
    expect(deliver.status).toBe(200);
    await settle();

    const trip = await prisma.deliveryTrip.findUniqueOrThrow({ where: { id: deliveryTripId! } });
    expect(trip.status).toBe("COMPLETED");
    expect(sent.some((message) => message.title === "Order completed by the shop")).toBe(true);

    await prisma.driver.update({ where: { id: driver.driverId }, data: { isAvailableForAssignment: false } });
  });

  it("a manager can't list another org's shop drivers or unverified applicants", async () => {
    const adminToken = await getSuperAdminToken();
    const mine = await createOrgWithGeoBranch(adminToken, { latitude: ORIGIN.lat, longitude: ORIGIN.lng });
    const theirs = await createOrgWithGeoBranch(adminToken, { latitude: ORIGIN.lat, longitude: ORIGIN.lng });
    const manager = await addMember(mine.organizationId, "MANAGER");
    const token = await login(manager.email, manager.password);

    const foreign = await request(app)
      .get("/api/drivers")
      .query({ branchId: theirs.branchId, shopOnly: "true" })
      .set("Authorization", `Bearer ${token}`)
      .set("x-organization-id", mine.organizationId);
    expect(foreign.status).toBe(404);

    const pending = await request(app)
      .get("/api/drivers")
      .query({ status: "PENDING_VERIFICATION" })
      .set("Authorization", `Bearer ${token}`)
      .set("x-organization-id", mine.organizationId);
    expect(pending.status).toBe(403);

    const own = await request(app)
      .get("/api/drivers")
      .query({ branchId: mine.branchId, shopOnly: "true" })
      .set("Authorization", `Bearer ${token}`)
      .set("x-organization-id", mine.organizationId);
    expect(own.status).toBe(200);
  });
});
