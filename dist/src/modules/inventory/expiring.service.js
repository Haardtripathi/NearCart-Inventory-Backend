"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.listExpiring = listExpiring;
exports.dateShelf = dateShelf;
exports.clearExpiring = clearExpiring;
const client_1 = require("@prisma/client");
const prisma_1 = require("../../config/prisma");
const ApiError_1 = require("../../utils/ApiError");
const branchAccess_1 = require("../../utils/branchAccess");
const decimal_1 = require("../../utils/decimal");
const numbering_1 = require("../../utils/numbering");
const inventory_service_1 = require("./inventory.service");
const DAY_MS = 24 * 60 * 60 * 1000;
const zero = (0, decimal_1.toDecimal)(0);
/** The shop's calendar day as midnight UTC, the way expiry dates are stored. "Best before 15 Jan" is still fine on 15 Jan. */
function today(timeZone) {
    return new Date(`${new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date())}T00:00:00.000Z`);
}
/**
 * What expires within `days`, soonest first, already expired ones included. Sales don't say which
 * delivery a packet came from, so `left` is worked out as if the shop sells the oldest first: what
 * is on the shelf is from the latest deliveries. It is "about", and never more than was delivered.
 */
async function listExpiring(organizationId, input) {
    const { timezone } = await prisma_1.prisma.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { timezone: true } });
    const now = today(timezone);
    const branch = input.branchId ? { branchId: Array.isArray(input.branchId) ? { in: input.branchId } : input.branchId } : {};
    const dated = {
        organizationId,
        ...branch,
        expiryDate: { not: null },
        quantityOnHand: { gt: 0 },
        variant: { deletedAt: null, product: { deletedAt: null } },
    };
    const soon = await prisma_1.prisma.inventoryBatch.findMany({
        where: { ...dated, expiryDate: { lte: new Date(now.getTime() + input.days * DAY_MS) } },
        orderBy: [{ expiryDate: "asc" }, { id: "asc" }],
        include: {
            branch: { select: { id: true, name: true } },
            variant: { select: { id: true, name: true, product: { select: { id: true, name: true, imageUrl: true } } } },
        },
    });
    const variantId = { in: [...new Set(soon.map((batch) => batch.variantId))] };
    const [batches, balances] = await Promise.all([
        prisma_1.prisma.inventoryBatch.findMany({ where: { ...dated, variantId }, select: { id: true, branchId: true, variantId: true, expiryDate: true, quantityOnHand: true } }),
        prisma_1.prisma.inventoryBalance.findMany({
            where: { organizationId, variantId, ...branch },
            select: { branchId: true, variantId: true, onHand: true },
        }),
    ]);
    const items = soon.flatMap((batch) => {
        const expiry = batch.expiryDate;
        const same = (row) => row.branchId === batch.branchId && row.variantId === batch.variantId;
        const newer = batches
            .filter((row) => same(row) && (row.expiryDate > expiry || (row.expiryDate.getTime() === expiry.getTime() && row.id > batch.id)))
            .reduce((sum, row) => sum.plus(row.quantityOnHand), zero);
        const shelf = (0, decimal_1.toDecimal)(balances.find(same)?.onHand).minus(newer);
        const left = shelf.lessThan(batch.quantityOnHand) ? shelf : (0, decimal_1.toDecimal)(batch.quantityOnHand);
        if (left.lessThanOrEqualTo(0))
            return [];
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
async function dateShelf(organizationId, input) {
    const where = { organizationId, branchId: input.branchId, variantId: input.variantId };
    const batchNumber = `EXP-${input.expiryDate.toISOString().slice(0, 10)}`;
    return prisma_1.prisma.$transaction(async (tx) => {
        const balance = await tx.inventoryBalance.findFirst({ where, select: { onHand: true } });
        const onHand = (0, decimal_1.toDecimal)(balance?.onHand);
        if (onHand.lessThanOrEqualTo(0))
            throw ApiError_1.ApiError.badRequest("There is none in stock. Type how many you add.");
        await (0, inventory_service_1.settleDatedBatches)(tx, where, onHand);
        const dated = await tx.inventoryBatch.findMany({ where: { ...where, expiryDate: { not: null }, quantityOnHand: { gt: 0 } }, select: { id: true, quantityOnHand: true } });
        const undated = dated.reduce((rest, batch) => rest.minus(batch.quantityOnHand), onHand);
        // All of it has a date already: the shop corrects the date.
        if (undated.lessThanOrEqualTo(0))
            await tx.inventoryBatch.updateMany({ where: { id: { in: dated.map((batch) => batch.id) } }, data: { quantityOnHand: 0, status: client_1.BatchStatus.CONSUMED } });
        const quantity = undated.greaterThan(0) ? undated : onHand;
        await tx.inventoryBatch.upsert({
            where: { organizationId_branchId_variantId_batchNumber: { ...where, batchNumber } },
            create: { ...where, batchNumber, expiryDate: input.expiryDate, quantityOnHand: quantity },
            update: { expiryDate: input.expiryDate, quantityOnHand: { increment: quantity }, status: client_1.BatchStatus.ACTIVE },
        });
        return { quantity: quantity.toNumber() };
    }, { maxWait: 10_000, timeout: 30_000 });
}
/** Dealt with: `removed` pieces leave the stock (thrown away, or back to the wholesaler); 0 = all of it was sold. */
async function clearExpiring(organizationId, actor, batchId, removed) {
    const batch = await prisma_1.prisma.inventoryBatch.findFirst({ where: { id: batchId, organizationId } });
    if (!batch)
        throw ApiError_1.ApiError.notFound("This delivery was not found");
    (0, branchAccess_1.assertBranchAccessOrThrow)(actor.branchAccess, batch.branchId);
    await prisma_1.prisma.$transaction(async (tx) => {
        // Two people tapping: only the first one takes stock out.
        const { count } = await tx.inventoryBatch.updateMany({
            where: { id: batch.id, quantityOnHand: { gt: 0 } },
            data: { quantityOnHand: 0, status: client_1.BatchStatus.CONSUMED },
        });
        if (count === 0)
            throw ApiError_1.ApiError.conflict("This was already taken care of");
        if (removed > 0) {
            await (0, inventory_service_1.applyStockMovement)(tx, {
                organizationId,
                branchId: batch.branchId,
                variantId: batch.variantId,
                movementType: client_1.StockMovementType.EXPIRED,
                referenceType: client_1.ReferenceType.STOCK_ADJUSTMENT,
                referenceId: (0, numbering_1.generateDocumentNumber)("EXP"),
                quantityDelta: -removed,
                note: `Expired ${batch.expiryDate?.toISOString().slice(0, 10) ?? ""}`.trim(),
                createdById: actor.userId,
            });
        }
    }, { maxWait: 10_000, timeout: 30_000 });
    return { removed };
}
