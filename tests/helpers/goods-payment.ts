/** A shop, its NearCart orders and its driver, for the goods-payment specs. Goods cost 50 a piece. */
import bcrypt from "bcrypt";
import request from "supertest";
import { expect } from "vitest";

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { getSuperAdminToken } from "./auth";
import { confirmSalesOrder, createOrgWithGeoBranch, createTestVariant, markSalesOrderReady } from "./catalog";
import { setupVerifiedDriver, type TestDriver } from "./driver";
import { offsetCoords, type LatLng } from "./geo";
import { uniqueSuffix } from "./ids";

type Method = "get" | "post" | "patch";
export const INTERNAL_TOKEN = process.env.MARKETPLACE_INTERNAL_TOKEN!;
export const PRICE = 50;
export const FEE = 30;

export interface Shop {
  token: string;
  organizationId: string;
  branchId: string;
  productId: string;
  variantId: string;
  at: LatLng;
}

/** Each area is 40 km from the last one, so no test sees another test's drivers. */
export function areaMaker(city: LatLng) {
  let area = 0;
  return () => offsetCoords(city, { north: 0, east: (area += 1) * 40 });
}

export async function createShop(at: LatLng): Promise<Shop> {
  const token = await getSuperAdminToken();
  const ids = await createOrgWithGeoBranch(token, { latitude: at.lat, longitude: at.lng });
  const variant = await createTestVariant(token, ids.organizationId);
  // The bridge always takes the shop's own price, not the one NearCart sends.
  await prisma.productVariant.update({ where: { id: variant.variantId }, data: { sellingPrice: PRICE } });
  return { token, ...ids, ...variant, at };
}

export const phone = () => `9${Math.floor(100000000 + Math.random() * 899999999)}`;
export const newDriver = (shop: Shop): Promise<TestDriver> => setupVerifiedDriver(shop.token, { latitude: shop.at.lat, longitude: shop.at.lng });

export interface OrderOptions {
  quantity?: number;
  method?: "COD" | "ONLINE" | "PAY_ON_PICKUP";
  status?: "PENDING" | "PAID";
  payable?: number;
  groupId?: string;
  phone?: string;
  speed?: "STANDARD" | "SAVER";
  extra?: object;
}

/** A NearCart order as the bridge sends it, not confirmed yet. */
export async function pushOrder(shop: Shop, options: OrderOptions = {}) {
  const externalOrderId = `nc-goods-${uniqueSuffix()}`;
  const goods = (options.quantity ?? 10) * PRICE;
  const drop = offsetCoords(shop.at, { north: 2, east: 0 });
  const response = await request(app)
    .post(`/api/internal/marketplace/organizations/${shop.organizationId}/sales-orders`)
    .set("x-internal-service-token", INTERNAL_TOKEN)
    .send({
      branchId: shop.branchId,
      externalOrderId,
      customer: { name: "Goods Customer", phone: options.phone ?? phone(), addressLine: "1 Goods Road", latitude: drop.lat, longitude: drop.lng },
      items: [{ inventoryProductId: shop.productId, inventoryVariantId: null, quantity: options.quantity ?? 10, unitPrice: PRICE }],
      payment: {
        method: options.method ?? "COD", status: options.status ?? "PENDING", itemTotal: goods, deliveryFee: FEE,
        discountTotal: goods + FEE - (options.payable ?? goods + FEE), amountPayable: options.payable ?? goods + FEE, currency: "INR",
      },
      delivery: { checkoutGroupId: options.groupId ?? null, combinedDelivery: Boolean(options.groupId), deliverySpeed: options.speed ?? "STANDARD" },
      ...options.extra,
    });
  expect(response.status).toBe(201);
  return { id: response.body.data.salesOrderId as string, externalOrderId };
}

export async function confirmedOrder(shop: Shop, options: OrderOptions = {}): Promise<string> {
  const { id } = await pushOrder(shop, options);
  await confirmSalesOrder(shop.token, shop.organizationId, id);
  return id;
}

/** Ready at the counter, and offered to a driver when one is near. */
export async function readyOrder(shop: Shop, options: OrderOptions = {}): Promise<string> {
  const id = await confirmedOrder(shop, options);
  await markSalesOrderReady(shop.token, shop.organizationId, id);
  return id;
}

export const row = (id: string) => prisma.salesOrder.findUniqueOrThrow({ where: { id } });
export const payments = (id: string) =>
  prisma.goodsPayment.findMany({ where: { salesOrderId: id }, orderBy: { createdAt: "asc" }, include: { events: { orderBy: { createdAt: "asc" } } } });

export function asShop(shop: Shop, token = shop.token) {
  const call = (method: Method, path: string, body?: object) =>
    request(app)[method](`/api${path}`).set("Authorization", `Bearer ${token}`).set("x-organization-id", shop.organizationId).send(body);
  return {
    call,
    order: async (id: string) => (await call("get", `/sales-orders/${id}`)).body.data,
    answer: (id: string, received: boolean, paymentId?: string) => call("post", `/sales-orders/${id}/goods-payment/answer`, { received, paymentId }),
    refundGiven: (id: string, paymentId?: string) => call("post", `/sales-orders/${id}/goods-payment/refund-given`, { paymentId }),
    allowLater: (id: string) => call("post", `/sales-orders/${id}/goods-payment/allow-after-delivery`, {}),
    money: async (query = "") => (await call("get", `/goods-payments${query}`)).body.data,
  };
}

export function asDriver(driver: TestDriver) {
  const call = (method: Method, path: string, body?: object) =>
    request(app)[method](`/api/driver${path}`).set("Authorization", `Bearer ${driver.token}`).send(body);
  return {
    call,
    orders: async () => (await call("get", "/orders")).body.data,
    trip: async () => (await call("get", "/orders/trip")).body.data,
    cash: async () => (await call("get", "/cash/summary")).body.data,
    accept: async (id: string) => expect((await call("post", `/orders/${id}/accept`)).status).toBe(200),
    step: (id: string, step: string, body: object = {}) => call("post", `/orders/${id}/${step}`, body),
    pay: (orderIds: string[], amount: number, method: "CASH" | "UPI" = "CASH") => call("post", "/orders/goods-payments", { orderIds, amount, method }),
    refundAnswer: (orderIds: string[], received: boolean) => call("post", "/orders/goods-payments/refund-answer", { orderIds, received }),
  };
}

export function asAdmin(token: string) {
  const call = (method: Method, path: string, body?: object) =>
    request(app)[method](`/api/platform/cash${path}`).set("Authorization", `Bearer ${token}`).send(body);
  return {
    call,
    dispute: async (orderId: string) => {
      const { body } = await call("get", "/disputes?limit=100");
      return body.data.items.find((item: { order: { id: string } }) => item.order.id === orderId);
    },
    resolve: (paymentId: string, outcome: string) => call("post", `/disputes/${paymentId}/resolve`, { outcome, note: "Called both" }),
  };
}

/** A member of the shop with one push token. */
export async function addMember(shop: Shop, role: "MANAGER" | "STAFF", branchAccess?: { scope: "ALL" | "SELECTED"; branchIds: string[] }) {
  const suffix = uniqueSuffix();
  const user = await prisma.user.create({
    data: {
      fullName: `Member ${suffix}`, email: `member-${suffix}@nearcart-inventory.test`,
      passwordHash: await bcrypt.hash("MemberPass123!", 4), emailVerified: true, isActive: true,
    },
  });
  await prisma.organizationMembership.create({
    data: {
      userId: user.id, organizationId: shop.organizationId, role, status: "ACTIVE", isDefault: true, acceptedAt: new Date(),
      ...(branchAccess ? { branchAccess } : {}),
    },
  });
  const pushToken = `ExponentPushToken[${role}-${suffix}]`;
  await prisma.deviceToken.create({ data: { ownerType: "USER", ownerId: user.id, expoPushToken: pushToken } });
  const response = await request(app).post("/api/auth/login").send({ email: user.email, password: "MemberPass123!" });
  expect(response.status).toBe(200);
  return { token: response.body.data.token as string, pushToken };
}
