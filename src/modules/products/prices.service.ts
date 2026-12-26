import { AuditAction, ProductStatus } from "@prisma/client";

import { prisma } from "../../config/prisma";
import { toDecimal } from "../../utils/decimal";
import { toJsonValue } from "../../utils/json";
import { copyPricesToSizes, SIZE_PRICE_MESSAGE } from "../../utils/looseSizes";

interface NewPrice {
  variantId: string;
  sellingPrice: number;
}

/**
 * The day's prices in one go (vegetables, milk, eggs). A price that can't be used is left out and
 * named, so one typing mistake doesn't throw away the other forty.
 */
export async function changePrices(organizationId: string, actorUserId: string, prices: NewPrice[]) {
  // The same size twice: the last one typed counts.
  const wanted = new Map(prices.map((price) => [price.variantId, toDecimal(price.sellingPrice).toDecimalPlaces(2)]));
  const variants = await prisma.productVariant.findMany({
    where: { id: { in: [...wanted.keys()] }, organizationId, deletedAt: null, product: { deletedAt: null, status: { not: ProductStatus.ARCHIVED } } },
    select: { id: true, sellingPrice: true, mrp: true, stockVariantId: true },
  });
  const known = new Map(variants.map((variant) => [variant.id, variant]));

  const refused: Array<{ variantId: string; message: string }> = [];
  const changes: Array<{ id: string; before: string; after: string }> = [];
  for (const [variantId, price] of wanted) {
    const variant = known.get(variantId);
    if (!variant) refused.push({ variantId, message: "This product is gone." });
    else if (variant.stockVariantId) refused.push({ variantId, message: SIZE_PRICE_MESSAGE });
    else if (!price.greaterThan(0)) refused.push({ variantId, message: "Type a price above 0." });
    else if (variant.mrp?.greaterThan(0) && price.greaterThan(variant.mrp) && !price.equals(variant.sellingPrice)) {
      refused.push({ variantId, message: `The MRP is ₹${variant.mrp.toString()}. You can't sell above it.` });
    } else if (!price.equals(variant.sellingPrice)) changes.push({ id: variantId, before: variant.sellingPrice.toString(), after: price.toString() });
  }

  if (changes.length > 0) {
    await prisma.$transaction(
      async (tx) => {
        for (const change of changes) {
          await tx.productVariant.updateMany({ where: { id: change.id, organizationId, deletedAt: null }, data: { sellingPrice: change.after } });
        }
        await copyPricesToSizes(tx, changes.map((change) => change.id));
        await tx.auditLog.createMany({
          data: changes.map((change) => ({
            organizationId,
            actorUserId,
            action: AuditAction.UPDATE,
            entityType: "ProductVariant",
            entityId: change.id,
            before: toJsonValue({ sellingPrice: change.before }),
            after: toJsonValue({ sellingPrice: change.after }),
          })),
        });
      },
      { maxWait: 10_000, timeout: 30_000 },
    );
  }
  const refusedIds = new Set(refused.map((line) => line.variantId));
  return { saved: [...wanted.keys()].filter((id) => !refusedIds.has(id)), refused };
}
