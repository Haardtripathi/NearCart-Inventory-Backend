/** "We don't have that, take this instead": the shop offers, the customer takes it or leaves it out. */
import request from "supertest";
import { describe, expect, it } from "vitest";

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { sweepExpiredPendingOrders } from "../../src/jobs/order-confirmation-sweep";
import { createTestVariant } from "../helpers/catalog";
import { areaMaker, asShop, createShop, FEE, INTERNAL_TOKEN, PRICE, pushOrder, row, type Shop } from "../helpers/goods-payment";

const nextArea = areaMaker({ lat: 15.4909, lng: 73.8278 });

interface OtherItem { name: string; price: number; stock: number; categoryId?: string }

async function sells(shop: Shop, { name, price, stock, categoryId }: OtherItem) {
  const ids = await createTestVariant(shop.token, shop.organizationId);
  await prisma.product.update({ where: { id: ids.productId }, data: { name, categoryId } });
  await prisma.productVariant.update({ where: { id: ids.variantId }, data: { sellingPrice: price, name: "500 g" } });
  await prisma.inventoryBalance.upsert({
    where: { organizationId_branchId_variantId: { organizationId: shop.organizationId, branchId: shop.branchId, variantId: ids.variantId } },
    create: { organizationId: shop.organizationId, branchId: shop.branchId, ...ids, onHand: stock },
    update: { onHand: stock },
  });
  return ids;
}

/** An order of 4 butter at ₹50, and what else the shop has. */
async function scene(extra?: object) {
  const shop = await createShop(nextArea());
  const parent = await prisma.category.create({ data: { organizationId: shop.organizationId, name: "Food", slug: "food" } });
  const newCategory = (name: string) =>
    prisma.category.create({ data: { organizationId: shop.organizationId, name, slug: name.toLowerCase(), parentId: parent.id } });
  const category = await newCategory("Dairy");
  await prisma.product.update({ where: { id: shop.productId }, data: { name: "Amul Butter", categoryId: category.id } });
  const other = await sells(shop, { name: "Britannia Butter", price: 60, stock: 3, categoryId: category.id });
  const order = await pushOrder(shop, { quantity: 4, extra });
  const [item] = await prisma.salesOrderItem.findMany({ where: { salesOrderId: order.id } });
  const answer = (body: object) =>
    request(app)
      .post(`/api/internal/marketplace/organizations/${shop.organizationId}/sales-orders/by-external/${order.externalOrderId}/partial-response`)
      .set("x-internal-service-token", INTERNAL_TOKEN)
      .send(body);
  const offer = (availableQuantity: number, replacement: object | null) =>
    asShop(shop).call("post", `/sales-orders/${order.id}/propose-partial`, { items: [{ salesOrderItemId: item!.id, availableQuantity, replacement }] });
  const view = async () => (await asShop(shop).order(order.id)) as { status: string; partialFulfilment: any; items: any[]; total: string };
  return { shop, category, newCategory, other, order, item: item!, answer, offer, view };
}

describe("what the shop can offer", () => {
  it("is like the missing item, sold here and in stock, or found by name", async () => {
    const { shop, category, newCategory, other, order, item } = await scene();
    const cheese = await sells(shop, { name: "Amul Cheese", price: 52, stock: 5, categoryId: category.id });
    const milk = await sells(shop, { name: "Fresh Milk", price: 49, stock: 5, categoryId: category.id });
    await sells(shop, { name: "Nutralite Butter", price: 50, stock: 0, categoryId: category.id });
    const jam = await sells(shop, { name: "Kissan Jam", price: 50, stock: 5, categoryId: (await newCategory("Spreads")).id });
    const soap = await sells(shop, { name: "Lux Soap", price: 50, stock: 5 });
    const find = async (search = "") =>
      (await asShop(shop).call("get", `/sales-orders/${order.id}/items/${item.id}/replacements?search=${search}`)).body.data.items;

    const found = await find();
    expect(found.map((entry: any) => entry.productId)).toEqual([cheese.productId, other.productId, milk.productId, jam.productId]);
    expect(found[1]).toMatchObject({ name: "Britannia Butter", size: "500 g", unitPrice: 60, stockLeft: 3 });
    expect((await find("soap%20lux")).map((entry: any) => entry.productId)).toEqual([soap.productId]);
    expect(await find("nutralite")).toEqual([]);
    expect((await asShop(shop).call("get", `/sales-orders/${order.id}/items/nope/replacements`)).status).toBe(404);
  });
});

describe("offering something instead", () => {
  it("adds what the customer takes, at the price they saw", async () => {
    const { shop, other, offer, order, answer, view } = await scene();
    const offered = await offer(0, { variantId: other.variantId, quantity: 2 });
    expect(offered.status, JSON.stringify(offered.body)).toBe(200);
    // Nobody said yes yet: the totals are without it.
    expect((await view()).partialFulfilment).toMatchObject({
      state: "AWAITING_CUSTOMER", proposedTotal: 0, proposedAmountPayable: FEE,
      replacements: [{ forName: "Amul Butter", name: "Britannia Butter", size: "500 g", quantity: 2, unitPrice: 60, lineTotal: 120, accepted: null }],
    });
    await prisma.productVariant.update({ where: { id: other.variantId }, data: { sellingPrice: 75 } });

    const itemId = (await view()).partialFulfilment.replacements[0].itemId;
    const answered = await answer({ accepted: true, replacementIds: [itemId], revisedPayment: { amountPayable: 120 + FEE } });
    expect(answered.body.data).toMatchObject({ applied: true, partialFulfilment: { proposedTotal: 120, proposedAmountPayable: 120 + FEE, replacements: [{ accepted: true }] } });
    expect((await view()).items).toHaveLength(1);

    expect((await asShop(shop).call("post", `/sales-orders/${order.id}/confirm`)).status).toBe(200);
    const confirmed = await view();
    expect(confirmed.items).toEqual([expect.objectContaining({ variantId: other.variantId, productNameSnapshot: "Britannia Butter" })]);
    expect([Number(confirmed.items[0].quantity), Number(confirmed.items[0].unitPrice), Number(confirmed.total)]).toEqual([2, 60, 120]);
    const balance = await prisma.inventoryBalance.findFirstOrThrow({ where: { variantId: other.variantId } });
    expect(Number(balance.onHand)).toBe(1);
  });

  it("leaves out what the customer doesn't want", async () => {
    const { shop, other, offer, order, answer, view } = await scene();
    await offer(3, { variantId: other.variantId, quantity: 1 });
    expect((await answer({ accepted: true })).body.data.partialFulfilment).toMatchObject({ proposedTotal: 3 * PRICE, replacements: [{ accepted: false }] });
    await asShop(shop).call("post", `/sales-orders/${order.id}/confirm`);
    const confirmed = await view();
    expect([confirmed.items.length, Number(confirmed.items[0].quantity), Number(confirmed.total)]).toEqual([1, 3, 3 * PRICE]);
  });

  it("can't end as an order with nothing in it", async () => {
    const { other, offer, order, answer } = await scene();
    await offer(0, { variantId: other.variantId, quantity: 1 });
    expect((await answer({ accepted: true, replacementIds: [] })).status).toBe(400);
    expect((await row(order.id)).status).toBe("PENDING");
    expect((await answer({ accepted: false })).body.data).toMatchObject({ applied: true, status: "CANCELLED" });
  });

  it("only takes what makes sense", async () => {
    const { shop, other, offer, item } = await scene();
    const soldOut = await sells(shop, { name: "Nutralite", price: 40, stock: 0 });
    const message = async (available: number, replacement: object) => {
      const { status, body } = await offer(available, replacement);
      return [status, body.message];
    };
    expect(await message(4, { variantId: other.variantId, quantity: 1 })).toEqual([400, expect.stringContaining("nothing to replace")]);
    expect(await message(0, { variantId: other.variantId, quantity: 4 })).toEqual([400, "You only have 3 of Britannia Butter"]);
    expect(await message(0, { variantId: soldOut.variantId, quantity: 1 })).toEqual([400, expect.stringContaining("out of stock")]);
    expect(await message(0, { variantId: item.variantId, quantity: 1 })).toEqual([400, expect.stringContaining("already in this order")]);
    expect((await offer(0, null)).status).toBe(400);
  });
});

describe("no answer in time", () => {
  const expire = async (id: string) => {
    const { deliveryAddress } = await row(id);
    const address = deliveryAddress as { partialFulfilment: object };
    const past = new Date(Date.now() - 60_000);
    await prisma.salesOrder.update({
      where: { id },
      data: { confirmationDeadlineAt: past, deliveryAddress: { ...address, partialFulfilment: { ...address.partialFulfilment, expiresAt: past.toISOString() } } as object },
    });
    await sweepExpiredPendingOrders();
  };

  it("sends the rest when the customer asked for that at checkout", async () => {
    const { other, offer, order, view } = await scene({ wishes: { ifMissing: "SEND_REST" } });
    await offer(2, { variantId: other.variantId, quantity: 1 });
    await expire(order.id);
    const sent = await view();
    expect([sent.status, sent.items.length, Number(sent.total)]).toEqual(["CONFIRMED", 1, 2 * PRICE]);
    expect(sent.partialFulfilment).toMatchObject({ state: "ACCEPTED", replacements: [{ accepted: false }] });
  });

  it("cancels when too little is left, and for everybody else", async () => {
    const [little, asks] = [await scene({ wishes: { ifMissing: "SEND_REST" } }), await scene()];
    await little.offer(1, { variantId: little.other.variantId, quantity: 1 });
    await asks.offer(3, { variantId: asks.other.variantId, quantity: 1 });
    await expire(little.order.id);
    await expire(asks.order.id);
    expect([(await row(little.order.id)).status, (await row(asks.order.id)).status]).toEqual(["CANCELLED", "CANCELLED"]);
  });
});
