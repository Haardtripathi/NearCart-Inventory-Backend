import { BatchStatus, ReferenceType, StockMovementType, type Prisma } from "@prisma/client";

import { prisma } from "../../config/prisma";
import { ApiError } from "../../utils/ApiError";
import { assertBranchAccessOrThrow } from "../../utils/branchAccess";
import { toDecimal } from "../../utils/decimal";
import { generateDocumentNumber } from "../../utils/numbering";
import { applyStockMovement, settleDatedBatches } from "./inventory.service";

const DAY_MS = 24 * 60 * 60 * 1000;
const zero = toDecimal(0);

/** The shop's calendar day as midnight UTC, the way expiry dates are stored. "Best before 15 Jan" is still fine on 15 Jan. */
function today(timeZone: string) {
  return new Date(`${new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date())}T00:00:00.000Z`);
}

/**
 * What expires within `days`, soonest first, already expired ones included. Sales don't say which
 * delivery a packet came from, so `left` is worked out as if the shop sells the oldest first: what
 * is on the shelf is from the latest deliveries. It is "about", and never more than was delivered.
 */
export async function listExpiring(organizationId: string, input: { branchId?: string | string[]; days: number }) {
  const { timezone } = await prisma.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { timezone: true } });
  const now = today(timezone);
  const branch = input.branchId ? { branchId: Array.isArray(input.branchId) ? { in: input.branchId } : input.branchId } : {};
  const dated: Prisma.InventoryBatchWhereInput = {
    organizationId,
    ...branch,
    expiryDate: { not: null },
    quantityOnHand: { gt: 0 },
    variant: { deletedAt: null, product: { deletedAt: null } },
  };
  const soon = await prisma.inventoryBatch.findMany({
    where: { ...dated, expiryDate: { lte: new Date(now.getTime() + input.days * DAY_MS) } },
    orderBy: [{ expiryDate: "asc" }, { id: "asc" }],
    include: {
      branch: { select: { id: true, name: true } },
      variant: { select: { id: true, name: true, product: { select: { id: true, name: true, imageUrl: true } } } },
    },
  });
  const variantId = { in: [...new Set(soon.map((batch) => batch.variantId))] };
  const [batches, balances] = await Promise.all([
    prisma.inventoryBatch.findMany({ where: { ...dated, variantId }, select: { id: true, branchId: true, variantId: true, expiryDate: true, quantityOnHand: true } }),
    prisma.inventoryBalance.findMany({
      where: { organizationId, variantId, ...branch },
      select: { branchId: true, variantId: true, onHand: true },
    }),
  ]);

  const items = soon.flatMap((batch) => {
    const expiry = batch.expiryDate!;
    const same = (row: { branchId: string; variantId: string }) => row.branchId === batch.branchId && row.variantId === batch.variantId;
    const newer = batches
      .filter((row) => same(row) && (row.expiryDate! > expiry || (row.expiryDate!.getTime() === expiry.getTime() && row.id > batch.id)))
      .reduce((sum, row) => sum.plus(row.quantityOnHand), zero);
    const shelf = toDecimal(balances.find(same)?.onHand).minus(newer);
    const left = shelf.lessThan(batch.quantityOnHand) ? shelf : toDecimal(batch.quantityOnHand);
    if (left.lessThanOrEqualTo(0)) return [];
    return [{
      id: batch.id,
      product: batch.variant.product,
      variant: { id: batch.variant.id, name: batch.variant.name },
      branch: batch.branch,
      expiryDate: expiry.toISOString().slice(0, 10),
      daysLeft: Math.round((expiry.getTime() - now.getTime()) / DAY_MS),
      left: left.toNumber(),
    }];
  });
  return { items, expired: items.filter((item) => item.daysLeft < 0).length };
}

/** Puts a date on what already stands on the shelf without one. The stock count stays the same. */
export async function dateShelf(organizationId: string, input: { branchId: string; variantId: string; expiryDate: Date }) {
  const where = { organizationId, branchId: input.branchId, variantId: input.variantId };
  const batchNumber = `EXP-${input.expiryDate.toISOString().slice(0, 10)}`;
  return prisma.$transaction(async (tx) => {
    const balance = await tx.inventoryBalance.findFirst({ where, select: { onHand: true } });
    const onHand = toDecimal(balance?.onHand);
    if (onHand.lessThanOrEqualTo(0)) throw ApiError.badRequest("There is none in stock. Type how many you add.");
    await settleDatedBatches(tx, where, onHand);
    const dated = await tx.inventoryBatch.findMany({ where: { ...where, expiryDate: { not: null }, quantityOnHand: { gt: 0 } }, select: { id: true, quantityOnHand: true } });
    const undated = dated.reduce((rest, batch) => rest.minus(batch.quantityOnHand), onHand);
    // All of it has a date already: the shop corrects the date.
    if (undated.lessThanOrEqualTo(0)) await tx.inventoryBatch.updateMany({ where: { id: { in: dated.map((batch) => batch.id) } }, data: { quantityOnHand: 0, status: BatchStatus.CONSUMED } });
    const quantity = undated.greaterThan(0) ? undated : onHand;
    await tx.inventoryBatch.upsert({
      where: { organizationId_branchId_variantId_batchNumber: { ...where, batchNumber } },
      create: { ...where, batchNumber, expiryDate: input.expiryDate, quantityOnHand: quantity },
      update: { expiryDate: input.expiryDate, quantityOnHand: { increment: quantity }, status: BatchStatus.ACTIVE },
    });
    return { quantity: quantity.toNumber() };
  }, { maxWait: 10_000, timeout: 30_000 });
}

/** Dealt with: `removed` pieces leave the stock (thrown away, or back to the wholesaler); 0 = all of it was sold. */
export async function clearExpiring(
  organizationId: string,
  actor: { userId: string; branchAccess: unknown },
  batchId: string,
  removed: number,
) {
  const batch = await prisma.inventoryBatch.findFirst({ where: { id: batchId, organizationId } });
  if (!batch) throw ApiError.notFound("This delivery was not found");
  assertBranchAccessOrThrow(actor.branchAccess, batch.branchId);

  await prisma.$transaction(async (tx) => {
    // Two people tapping: only the first one takes stock out.
    const { count } = await tx.inventoryBatch.updateMany({
      where: { id: batch.id, quantityOnHand: { gt: 0 } },
      data: { quantityOnHand: 0, status: BatchStatus.CONSUMED },
    });
    if (count === 0) throw ApiError.conflict("This was already taken care of");
    if (removed > 0) {
      await applyStockMovement(tx, {
        organizationId,
        branchId: batch.branchId,
        variantId: batch.variantId,
        movementType: StockMovementType.EXPIRED,
        referenceType: ReferenceType.STOCK_ADJUSTMENT,
        referenceId: generateDocumentNumber("EXP"),
        quantityDelta: -removed,
        note: `Expired ${batch.expiryDate?.toISOString().slice(0, 10) ?? ""}`.trim(),
        createdById: actor.userId,
      });
    }
  }, { maxWait: 10_000, timeout: 30_000 });
  return { removed };
}
