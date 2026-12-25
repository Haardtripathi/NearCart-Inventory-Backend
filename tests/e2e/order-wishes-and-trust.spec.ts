/**
 * What a customer may ask for with an order (send the rest, change for a note), corrections to the
 * address while it runs, and what a shop sees about the customer and can do about it.
 */
import { createHash } from "node:crypto";

import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/services/push-notification.service", async (original) => ({
  ...(await original<typeof import("../../src/services/push-notification.service")>()),
  sendPushToDriver: vi.fn(async () => undefined),
}));

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { sendPushToDriver } from "../../src/services/push-notification.service";
import { addMember, areaMaker, asDriver, asShop, createShop, INTERNAL_TOKEN, newDriver, phone, pushOrder, readyOrder, row, type Shop } from "../helpers/goods-payment";
import { uniqueSuffix } from "../helpers/ids";

const nextArea = areaMaker({ lat: 15.2993, lng: 74.124 });
const accountKey = () => createHash("sha256").update(uniqueSuffix()).digest("hex");
const customer = (shop: Shop, extra: object) => ({ name: "Goods Customer", addressLine: "1 Goods Road", latitude: shop.at.lat + 0.018, longitude: shop.at.lng, ...extra });
const changeDetails = (shop: Shop, externalOrderId: string, body: object) =>
  request(app)
    .patch(`/api/internal/marketplace/organizations/${shop.organizationId}/sales-orders/by-external/${externalOrderId}/delivery-details`)
    .set("x-internal-service-token", INTERNAL_TOKEN)
    .send(body);

afterEach(() => { vi.mocked(sendPushToDriver).mockClear(); });

describe("wishes", () => {
  it("shows the shop and the driver what the customer asked for", async () => {
    const shop = await createShop(nextArea());
    const driver = await newDriver(shop);
    const id = await readyOrder(shop, { extra: { wishes: { ifMissing: "SEND_REST", paysWith: 500 } } });

    expect(await asShop(shop).order(id)).toMatchObject({ wishes: { ifMissing: "SEND_REST", paysWith: 500 }, amountToCollect: 530 });
    const order = (await asDriver(driver).orders()).find((entry: { id: string }) => entry.id === id);
    expect(order).toMatchObject({ amountToCollect: 530, changeToBring: 470, weightKg: 5 });
    const drop = (await asDriver(driver).trip()).stops.find((stop: { kind: string }) => stop.kind === "DROP");
    expect(drop).toMatchObject({ amountToCollect: 530, changeToBring: 470 });
  });

  it("leaves both out for orders without wishes", async () => {
    const shop = await createShop(nextArea());
    const { id } = await pushOrder(shop);
    expect(await asShop(shop).order(id)).toMatchObject({ wishes: null, changeToBring: null });
  });
});

describe("corrected delivery details", () => {
  it("changes the words, keeps the place and the bill, and tells the driver", async () => {
    const shop = await createShop(nextArea());
    const driver = await newDriver(shop);
    const id = await readyOrder(shop, { extra: { wishes: { paysWith: 100 } } });
    const before = await row(id);
    await asDriver(driver).accept(id);
    const newPhone = phone();

    const details = { addressLine: "Flat 402, B wing, 1 Goods Road", phone: newPhone, notes: "Bell doesn't work" };
    expect((await changeDetails(shop, before.externalOrderId!, details)).status).toBe(200);

    const order = (await asDriver(driver).orders())[0];
    expect(order).toMatchObject({ customer: { phone: newPhone }, amountToCollect: 530, changeToBring: 70, assignedAt: before.assignedAt!.toISOString() });
    expect(order.deliveryAddress).toMatchObject({ addressLine: details.addressLine, latitude: expect.closeTo(shop.at.lat + 0.018, 2) });
    expect((await row(id)).notes).toBe(details.notes);
    const told = () => vi.mocked(sendPushToDriver).mock.calls.filter(([, notice]) => notice.data?.type === "ADDRESS_CHANGED");
    expect(told()).toHaveLength(1);
    expect(told()[0]![1].body).toContain("Flat 402");

    // The same again (a lost answer) tells nobody twice.
    expect((await changeDetails(shop, before.externalOrderId!, details)).status).toBe(200);
    expect(told()).toHaveLength(1);
  });

  it("refuses a finished order and another shop's order", async () => {
    const shop = await createShop(nextArea());
    const { id, externalOrderId } = await pushOrder(shop);
    const details = { addressLine: "Flat 1", phone: phone() };
    expect((await changeDetails(await createShop(nextArea()), externalOrderId, details)).status).toBe(404);
    await prisma.salesOrder.update({ where: { id }, data: { status: "DELIVERED" } });
    const refused = await changeDetails(shop, externalOrderId, details);
    expect(refused.status).toBe(409);
    expect((await row(id)).deliveryAddress).not.toMatchObject({ addressLine: "Flat 1" });
  });
});

describe("the shop and its customers", () => {
  it("counts delivered and not taken orders of the same account, whatever the phone", async () => {
    const shop = await createShop(nextArea());
    const key = accountKey();
    const order = () => pushOrder(shop, { extra: { customer: customer(shop, { phone: phone(), key }) } });
    const [first, second, third] = [await order(), await order(), await order()];
    await prisma.salesOrder.update({ where: { id: first.id }, data: { status: "DELIVERED" } });
    await prisma.salesOrder.update({ where: { id: second.id }, data: { status: "RETURNED", rejectionReason: "Customer refused the order" } });
    await pushOrder(shop, { extra: { customer: customer(shop, { phone: phone(), key: accountKey() }) } });

    const detail = await asShop(shop).order(third.id);
    expect(detail.customerHistory).toEqual({ delivered: 1, notTaken: 1, blockedId: null });
    expect(detail).not.toHaveProperty("customerKey");
    const list = (await asShop(shop).call("get", "/sales-orders?limit=50")).body.data.items;
    expect(list.find((entry: { id: string }) => entry.id === third.id).customerHistory).toEqual({ delivered: 1, notTaken: 1, blockedId: null });
    expect(list.find((entry: { id: string }) => entry.id === first.id).customerHistory).toBeNull();
  });

  it("doesn't blame the customer for a wrong address or a broken scooter", async () => {
    const shop = await createShop(nextArea());
    const number = phone();
    const first = await pushOrder(shop, { phone: number });
    await prisma.salesOrder.update({ where: { id: first.id }, data: { status: "RETURNED", rejectionReason: "The delivery partner's vehicle broke down" } });
    const second = await pushOrder(shop, { phone: number });
    expect((await asShop(shop).order(second.id)).customerHistory).toEqual({ delivered: 0, notTaken: 0, blockedId: null });
  });

  it("blocks by account and by phone, only new orders, and lets them back in", async () => {
    const shop = await createShop(nextArea());
    const manager = asShop(shop, (await addMember(shop, "MANAGER")).token);
    const [key, number] = [accountKey(), phone()];
    const running = await pushOrder(shop, { extra: { customer: customer(shop, { phone: number, key }) } });

    const blocked = await manager.call("post", `/sales-orders/${running.id}/block-customer`, { reason: "Never opens the door" });
    expect(blocked.status).toBe(200);
    expect(blocked.body.data.customerHistory.blockedId).toEqual(expect.any(String));
    expect((await row(running.id)).status).toBe("PENDING");

    const send = (extra: object) => request(app)
      .post(`/api/internal/marketplace/organizations/${shop.organizationId}/sales-orders`)
      .set("x-internal-service-token", INTERNAL_TOKEN)
      .send({ branchId: shop.branchId, externalOrderId: `nc-${uniqueSuffix()}`, customer: customer(shop, extra), items: [{ inventoryProductId: shop.productId, inventoryVariantId: null, quantity: 1, unitPrice: 50 }] });
    for (const extra of [{ phone: phone(), key }, { phone: number, key: accountKey() }]) {
      const refused = await send(extra);
      expect(refused.status).toBe(409);
      expect(JSON.stringify(refused.body)).toContain("CUSTOMER_BLOCKED");
    }
    expect((await send({ phone: phone(), key: accountKey() })).status).toBe(201);

    const { items } = (await manager.call("get", "/customers/blocked")).body.data;
    expect(items).toEqual([expect.objectContaining({ phone: number, reason: "Never opens the door" })]);
    const other = asShop(await createShop(nextArea()));
    expect((await other.call("get", "/customers/blocked")).body.data.items).toEqual([]);
    expect((await request(app).delete(`/api/customers/blocked/${items[0].id}`).set("Authorization", `Bearer ${shop.token}`).set("x-organization-id", shop.organizationId)).status).toBe(200);
    expect((await send({ phone: number, key })).status).toBe(201);
  });

  it("is for managers and for app orders", async () => {
    const shop = await createShop(nextArea());
    const { id } = await pushOrder(shop);
    const staff = asShop(shop, (await addMember(shop, "STAFF")).token);
    expect((await staff.call("post", `/sales-orders/${id}/block-customer`, {})).status).toBe(403);
    expect((await staff.call("get", "/customers/blocked")).status).toBe(200);
  });
});

describe("prices above the MRP", () => {
  const priced = async () => {
    const shop = await createShop(nextArea());
    await prisma.productVariant.update({ where: { id: shop.variantId }, data: { sellingPrice: 40, mrp: 45 } });
    const change = (body: object) => asShop(shop).call("patch", `/products/${shop.productId}/variants/${shop.variantId}`, body);
    return { shop, change };
  };

  it("refuses them, also when only the MRP goes down", async () => {
    const { change } = await priced();
    const refused = await change({ sellingPrice: 46 });
    expect(refused.status).toBe(400);
    expect(refused.body.message).toBe("The selling price can't be more than the MRP (₹45)");
    expect((await change({ mrp: 39 })).status).toBe(400);
    expect((await change({ sellingPrice: 45 })).status).toBe(200);
    expect((await change({ sellingPrice: 50, mrp: 50 })).status).toBe(200);
  });

  it("still lets an old product above its MRP be edited otherwise", async () => {
    const { shop, change } = await priced();
    await prisma.productVariant.update({ where: { id: shop.variantId }, data: { sellingPrice: 60 } });
    expect((await change({ sellingPrice: 60, mrp: 45, reorderLevel: 3 })).status).toBe(200);
    expect((await change({ sellingPrice: 55 })).status).toBe(400);
    expect((await change({ sellingPrice: 44 })).status).toBe(200);
  });
});
