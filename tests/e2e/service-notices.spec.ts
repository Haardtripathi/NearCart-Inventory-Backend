/** NearCart's own notices: who sees them, and the pause on new orders in an area. */
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/services/push-notification.service", async (original) => ({
  ...(await original<typeof import("../../src/services/push-notification.service")>()),
  sendPushToOrgStaff: vi.fn(async () => undefined),
  sendPushToTokens: vi.fn(async () => undefined),
}));

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { sendPushToOrgStaff } from "../../src/services/push-notification.service";
import { getSuperAdminToken } from "../helpers/auth";
import { addMember, areaMaker, asDriver, asShop, createShop, INTERNAL_TOKEN, newDriver } from "../helpers/goods-payment";

const nextArea = areaMaker({ lat: 26.8467, lng: 80.9462 });
const admin = async (method: "get" | "post", path: string, body?: object) =>
  request(app)[method](`/api/platform/notices${path}`).set("Authorization", `Bearer ${await getSuperAdminToken()}`).send(body);
const forCustomers = async () =>
  (await request(app).get("/api/internal/marketplace/notices").set("x-internal-service-token", INTERNAL_TOKEN)).body.data.items as Array<{ id: string }>;
const ids = (items: Array<{ id: string }>) => items.map((item) => item.id);

afterEach(async () => { await prisma.serviceNotice.deleteMany(); vi.mocked(sendPushToOrgStaff).mockClear(); });

describe("notices", () => {
  it("reaches the shops and drivers around the place, and tells them when it ends", async () => {
    const [near, far] = [await createShop(nextArea()), await createShop(nextArea())];
    const [nearDriver, farDriver] = [await newDriver(near), await newDriver(far)];
    // By name: the list shows 30 places, and other tests' shops are in the same database.
    const { name } = await prisma.branch.findUniqueOrThrow({ where: { id: near.branchId } });
    const places = (await admin("get", `/places?search=${encodeURIComponent(name)}`)).body.data.items;
    expect(places).toEqual(expect.arrayContaining([expect.objectContaining({ id: near.branchId })]));

    const created = await admin("post", "", {
      title: "Heavy rain", message: "Riders wait until the roads are clear.", pausesOrders: true, audience: "DRIVERS", minutes: 90, area: { branchId: near.branchId, radiusKm: 3 },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const { id } = created.body.data;
    expect(created.body.data).toMatchObject({ audience: "ALL", areaName: expect.stringMatching(/^within 3 km of /) });

    const shopSees = async (shop: typeof near) => ids((await asShop(shop).call("get", "/notices")).body.data.items);
    const driverSees = async (driver: typeof nearDriver) => ids((await asDriver(driver).call("get", "/notices")).body.data.items);
    expect([await shopSees(near), await shopSees(far)]).toEqual([[id], []]);
    expect([await driverSees(nearDriver), await driverSees(farDriver)]).toEqual([[id], []]);
    expect(await forCustomers()).toEqual([expect.objectContaining({ id, pausesOrders: true, radiusKm: 3 })]);

    const told = () => vi.mocked(sendPushToOrgStaff).mock.calls.filter(([org]) => org === near.organizationId).map(([, push]) => push.title);
    await vi.waitFor(() => expect(told()).toHaveLength(1));
    expect(told()[0]).toMatch(/^No new orders until /);
    expect(vi.mocked(sendPushToOrgStaff).mock.calls.some(([org]) => org === far.organizationId)).toBe(false);

    await admin("post", `/${id}/end`);
    await admin("post", `/${id}/end`);
    await vi.waitFor(() => expect(told()).toHaveLength(2));
    expect(told()[1]).toBe("NearCart takes orders again");
    expect(await shopSees(near)).toEqual([]);
    expect(await forCustomers()).toEqual([]);
    expect(ids((await admin("get", "")).body.data.past)).toContain(id);
  });

  it("goes only to the audience, everywhere without an area, and ends by itself", async () => {
    const shop = await createShop(nextArea());
    const driver = await newDriver(shop);
    const { id } = (await admin("post", "", { title: "Payout on Monday", message: "This week's money comes on Monday.", audience: "DRIVERS", minutes: 60 })).body.data;
    expect(ids((await asDriver(driver).call("get", "/notices")).body.data.items)).toEqual([id]);
    expect((await asShop(shop).call("get", "/notices")).body.data.items).toEqual([]);
    expect(await forCustomers()).toEqual([]);
    expect(sendPushToOrgStaff).not.toHaveBeenCalled();
    await prisma.serviceNotice.update({ where: { id }, data: { endsAt: new Date(Date.now() - 1000) } });
    expect((await asDriver(driver).call("get", "/notices")).body.data.items).toEqual([]);
  });

  it("is for NearCart's admins only", async () => {
    const shop = await createShop(nextArea());
    const { token } = await addMember(shop, "MANAGER");
    expect((await asShop(shop, token).call("post", "/platform/notices", { title: "Hello", message: "Hello all", minutes: 60 })).status).toBe(403);
    expect((await admin("post", "", { title: "Hi", message: "", minutes: 5 })).status).toBe(400);
  });
});
