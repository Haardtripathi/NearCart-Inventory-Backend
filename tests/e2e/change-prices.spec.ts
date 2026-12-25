/** The day's prices, all at once. */
import request from "supertest";
import { describe, expect, it } from "vitest";

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { addMember, areaMaker, createShop, type Shop } from "../helpers/goods-payment";

// Erode — dedicated to this file (every geo spec has its own far-apart city).
const nextArea = areaMaker({ lat: 11.341, lng: 77.7172 });

const change = (shop: Shop, token: string, prices: Array<{ variantId: string; sellingPrice: unknown }>) =>
  request(app).patch("/api/products/prices").set("Authorization", `Bearer ${token}`).set("x-organization-id", shop.organizationId).send({ prices });
const variantOf = async (shop: Shop) => prisma.productVariant.findFirstOrThrow({ where: { organizationId: shop.organizationId } });
const priceOf = async (id: string) => Number((await prisma.productVariant.findUniqueOrThrow({ where: { id } })).sellingPrice);

describe("changing many prices at once", () => {
  it("saves the good ones and names the others", async () => {
    const shop = await createShop(nextArea());
    const { token } = await addMember(shop, "MANAGER");
    const first = await variantOf(shop);
    const copy = (sku: string, data: object) =>
      prisma.productVariant.create({ data: { organizationId: shop.organizationId, productId: first.productId, name: sku, sku: `${first.sku}-${sku}`, costPrice: 1, sellingPrice: 40, ...data } });
    const [onions, milk, gone] = [await copy("onions", {}), await copy("milk", { mrp: 45 }), await copy("gone", { deletedAt: new Date() })];

    const answer = await change(shop, token, [
      { variantId: onions.id, sellingPrice: "37.50" },
      { variantId: milk.id, sellingPrice: 46 },
      { variantId: gone.id, sellingPrice: 10 },
      { variantId: first.id, sellingPrice: 0 },
    ]);
    expect(answer.status).toBe(200);
    expect(answer.body.data.saved).toEqual([onions.id]);
    expect(answer.body.data.refused).toEqual(expect.arrayContaining([
      { variantId: milk.id, message: "The MRP is ₹45. You can't sell above it." },
      { variantId: gone.id, message: "This product is gone." },
      { variantId: first.id, message: "Type a price above 0." },
    ]));
    expect(await priceOf(onions.id)).toBe(37.5);
    expect(await priceOf(milk.id)).toBe(40);
    // Who changed it, and from what.
    expect(await prisma.auditLog.findFirst({ where: { entityId: onions.id } })).toMatchObject({ before: { sellingPrice: "40" }, after: { sellingPrice: "37.5" } });
  });

  it("only for managers, and only for the own shop", async () => {
    const [mine, other] = [await createShop(nextArea()), await createShop(nextArea())];
    const theirs = await variantOf(other);
    const before = await priceOf(theirs.id);
    const { token: staff } = await addMember(mine, "STAFF");
    expect((await change(mine, staff, [{ variantId: (await variantOf(mine)).id, sellingPrice: 5 }])).status).toBe(403);
    const { token } = await addMember(mine, "MANAGER");
    expect((await change(mine, token, [{ variantId: theirs.id, sellingPrice: 5 }])).body.data).toEqual({ saved: [], refused: [{ variantId: theirs.id, message: "This product is gone." }] });
    expect(await priceOf(theirs.id)).toBe(before);
    expect((await change(mine, token, [{ variantId: theirs.id, sellingPrice: "abc" }])).status).toBe(400);
    expect((await change(mine, token, [])).status).toBe(400);
  });
});
