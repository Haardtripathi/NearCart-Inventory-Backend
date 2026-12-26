import { Prisma } from "@prisma/client";

import type { DbClient } from "../types/prisma";
import { toDecimal } from "./decimal";

/**
 * Loose goods: one size (1 kg) holds the stock and the price, and the others (250 g, 2 kg) point at
 * it with `stockVariantId` and `stockFactor` (0.25, 2). What is sold in any size leaves the one heap.
 * The balances of those sizes are only a copy ("how many 250 g can still be filled"), written here in
 * the same transaction, so everything that reads stock keeps working. Never change them elsewhere.
 */
export const isLooseSize = (variant: { stockVariantId: string | null; stockFactor: Prisma.Decimal | null }) =>
  Boolean(variant.stockVariantId && variant.stockFactor?.greaterThan(0));

const sizesOf = (db: DbClient, stockVariantIds: string[]) =>
  db.productVariant.findMany({
    where: { stockVariantId: { in: stockVariantIds }, deletedAt: null },
    select: { id: true, organizationId: true, productId: true, stockVariantId: true, stockFactor: true, sellingPrice: true, mrp: true, costPrice: true },
  });

/** Call after every change of the heap's balance. */
export async function copyStockToSizes(
  db: DbClient,
  balance: { branchId: string; variantId: string; onHand: Prisma.Decimal; reserved: Prisma.Decimal },
) {
  for (const size of await sizesOf(db, [balance.variantId])) {
    const onHand = balance.onHand.minus(balance.reserved).dividedBy(size.stockFactor!).floor();
    const { count } = await db.inventoryBalance.updateMany({ where: { branchId: balance.branchId, variantId: size.id }, data: { onHand, reserved: 0 } });
    if (count === 0) {
      await db.inventoryBalance.create({
        data: { organizationId: size.organizationId, branchId: balance.branchId, productId: size.productId, variantId: size.id, onHand, reserved: 0, incoming: 0 },
      });
    }
  }
}

/** What a size costs, from the price of 1 kg. Whole rupees, as customers pay them. */
export function sizeAmounts(base: { sellingPrice: Prisma.Decimal; mrp: Prisma.Decimal | null; costPrice: Prisma.Decimal }, factor: Prisma.Decimal.Value) {
  const whole = (amount: Prisma.Decimal) => Prisma.Decimal.max(1, amount.times(factor).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP));
  const sellingPrice = whole(base.sellingPrice);
  return {
    sellingPrice,
    // Rounding must not put the price above the MRP.
    mrp: base.mrp?.greaterThan(0) ? Prisma.Decimal.max(sellingPrice, whole(base.mrp)) : null,
    costPrice: toDecimal(base.costPrice).times(factor).toDecimalPlaces(2),
  };
}

/** Call after a price change: the sizes of these variants follow. */
export async function copyPricesToSizes(db: DbClient, variantIds: string[]) {
  const sizes = await sizesOf(db, variantIds);
  if (sizes.length === 0) return;
  const bases = await db.productVariant.findMany({
    where: { id: { in: sizes.map((size) => size.stockVariantId!) } },
    select: { id: true, sellingPrice: true, mrp: true, costPrice: true },
  });
  const baseById = new Map(bases.map((base) => [base.id, base]));
  for (const size of sizes) {
    const base = baseById.get(size.stockVariantId!);
    if (base) await db.productVariant.update({ where: { id: size.id }, data: sizeAmounts(base, size.stockFactor!) });
  }
}

export const SIZE_PRICE_MESSAGE = "This size follows the price of the full size. Change that one.";
