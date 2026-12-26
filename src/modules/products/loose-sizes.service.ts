import { AuditAction, Prisma, ProductType, TrackMethod } from "@prisma/client";

import { prisma } from "../../config/prisma";
import { ApiError } from "../../utils/ApiError";
import type { LocaleContext } from "../../utils/localization";
import { copyStockToSizes, sizeAmounts } from "../../utils/looseSizes";
import { createAuditLog } from "../audit/audit.service";
import { getProductById } from "./products.service";

export type LooseUnit = "KG" | "L";

/** 0.25 → "250 g", 1.5 → "1.5 kg". */
export function looseSizeName(unit: LooseUnit, size: number): string {
  if (size < 1) return `${Math.round(size * 1000)} ${unit === "KG" ? "g" : "ml"}`;
  return `${size} ${unit === "KG" ? "kg" : "L"}`;
}

/**
 * Sells a product loose: its price and stock are for 1 kg (or 1 L), and customers choose one of
 * `sizes`. No sizes turns it back into an ordinary product. A size that was taken off and comes back
 * is the same row again, so old orders and carts still know it.
 */
export async function setLooseSizes(
  organizationId: string,
  productId: string,
  actorUserId: string,
  input: { unit: LooseUnit; sizes: number[] },
  localeContext: LocaleContext,
) {
  const sizes = [...new Set(input.sizes)].filter((size) => size !== 1).sort((a, b) => a - b);
  await prisma.$transaction(
    async (tx) => {
      const product = await tx.product.findFirst({ where: { id: productId, organizationId, deletedAt: null }, include: { variants: { include: { balances: true } } } });
      if (!product) throw ApiError.notFound("Product not found");
      const live = product.variants.filter((variant) => !variant.deletedAt);
      const base = live.find((variant) => !variant.stockVariantId && product.variants.some((size) => size.stockVariantId === variant.id)) ?? live[0];
      if (!base || live.some((variant) => variant.id !== base.id && variant.stockVariantId !== base.id)) {
        throw ApiError.badRequest("This product has sizes of its own. Remove them first, or make a new product to sell it loose.");
      }

      const old = product.variants.filter((variant) => variant.stockVariantId === base.id);
      const kept = new Set<string>();
      const skus = new Set(
        (await tx.productVariant.findMany({ where: { organizationId, sku: { startsWith: `${base.sku}-` } }, select: { sku: true } })).map((variant) => variant.sku),
      );
      for (const size of sizes) {
        const name = looseSizeName(input.unit, size);
        const data = { ...sizeAmounts(base, size), name, weight: size, stockFactor: size, isActive: true, isDefault: false, deletedAt: null };
        const known = old.find((variant) => !kept.has(variant.id) && variant.stockFactor?.equals(size));
        if (known) {
          kept.add(known.id);
          await tx.productVariant.update({ where: { id: known.id }, data });
          continue;
        }
        let sku = `${base.sku}-${name.replace(/\s/g, "").toUpperCase()}`;
        for (let suffix = 2; skus.has(sku); suffix += 1) sku = `${base.sku}-${name.replace(/\s/g, "").toUpperCase()}-${suffix}`;
        await tx.productVariant.create({ data: { ...data, sku, organizationId, productId, stockVariantId: base.id } });
      }
      await tx.productVariant.updateMany({
        where: { stockVariantId: base.id, deletedAt: null, id: { notIn: [...kept] }, stockFactor: { notIn: sizes } },
        data: { deletedAt: new Date(), isActive: false },
      });

      if (sizes.length > 0) {
        const name = looseSizeName(input.unit, 1);
        // "Tomato" in Gujarati as the name of the size would now stand beside "250 g".
        if (base.name !== name) await tx.productVariantTranslation.deleteMany({ where: { variantId: base.id } });
        await tx.productVariant.update({ where: { id: base.id }, data: { name, weight: 1, isDefault: true, isActive: true } });
      }
      await tx.product.update({
        where: { id: productId },
        data: {
          productType: sizes.length > 0 ? ProductType.VARIABLE : ProductType.SIMPLE,
          hasVariants: sizes.length > 0,
          trackMethod: sizes.length === 0 ? product.trackMethod : input.unit === "KG" ? TrackMethod.WEIGHT : TrackMethod.VOLUME,
          updatedById: actorUserId,
        },
      });
      for (const balance of base.balances) await copyStockToSizes(tx, balance);
      await createAuditLog(tx, {
        organizationId, actorUserId, action: AuditAction.UPDATE, entityType: "Product", entityId: productId,
        before: { looseSizes: old.filter((variant) => !variant.deletedAt).map((variant) => variant.name) },
        after: { looseSizes: sizes.map((size) => looseSizeName(input.unit, size)) } satisfies Prisma.InputJsonObject,
      });
    },
    { maxWait: 10_000, timeout: 30_000 },
  );
  return getProductById(organizationId, productId, localeContext);
}
