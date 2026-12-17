import { AuditAction, PurchaseReceiptStatus, ReferenceType, StockMovementType } from "@prisma/client";

import { prisma } from "../../config/prisma";
import { toDecimal } from "../../utils/decimal";
import { ApiError } from "../../utils/ApiError";
import { syncEntityFieldTranslations } from "../../utils/entityFieldTranslations";
import { assertBranchInOrg, assertSupplierInOrg, assertVariantInOrg } from "../../utils/guards";
import { toNullableJsonValue } from "../../utils/json";
import { generateDocumentNumber } from "../../utils/numbering";
import { buildPagination, getPagination } from "../../utils/pagination";
import { createAuditLog } from "../audit/audit.service";
import { applyStockMovement, runStockTransaction } from "../inventory/inventory.service";

interface PurchaseItemInput {
  productId: string;
  variantId: string;
  quantity: string | number;
  unitCost: string | number;
  taxRate?: string | number;
  discountAmount?: string | number;
  batchNumber?: string;
  expiryDate?: Date;
  metadata?: unknown;
}

const INTERACTIVE_TRANSACTION_OPTIONS = {
  maxWait: 10_000,
  timeout: 30_000,
} as const;

async function preparePurchaseItems(organizationId: string, items: PurchaseItemInput[]) {
  let subtotal = toDecimal(0);
  let taxTotal = toDecimal(0);
  let discountTotal = toDecimal(0);
  let total = toDecimal(0);

  const preparedItems = [];

  for (const item of items) {
    const variant = await assertVariantInOrg(prisma, organizationId, item.variantId);

    if (variant.productId !== item.productId) {
      throw ApiError.badRequest("Purchase item productId does not match the selected variant");
    }

    const quantity = toDecimal(item.quantity);
    const unitCost = toDecimal(item.unitCost);
    const taxRate = toDecimal(item.taxRate ?? 0);
    const discountAmount = toDecimal(item.discountAmount ?? 0);

    if (quantity.lessThanOrEqualTo(0)) {
      throw ApiError.badRequest("Purchase quantities must be positive");
    }

    if (unitCost.isNegative()) {
      throw ApiError.badRequest("Unit cost cannot be negative");
    }

    const lineBase = quantity.mul(unitCost);

    if (taxRate.isNegative() || taxRate.greaterThan(100)) {
      throw ApiError.badRequest("Tax rate must be between 0 and 100");
    }

    if (discountAmount.isNegative() || discountAmount.greaterThan(lineBase)) {
      throw ApiError.badRequest("Discount cannot be more than the price of the item");
    }

    const taxAmount = lineBase.mul(taxRate).div(100);
    const lineTotal = lineBase.minus(discountAmount).plus(taxAmount);

    subtotal = subtotal.plus(lineBase);
    taxTotal = taxTotal.plus(taxAmount);
    discountTotal = discountTotal.plus(discountAmount);
    total = total.plus(lineTotal);

    preparedItems.push({
      productId: item.productId,
      variantId: item.variantId,
      quantity,
      unitCost,
      taxRate,
      taxAmount,
      discountAmount,
      lineTotal,
      batchNumber: item.batchNumber ?? null,
      expiryDate: item.expiryDate,
      metadata: toNullableJsonValue(item.metadata),
    });
  }

  return {
    items: preparedItems,
    totals: {
      subtotal,
      taxTotal,
      discountTotal,
      total,
    },
  };
}

export async function listPurchases(
  organizationId: string,
  query: {
    page: number;
    limit: number;
    search?: string;
    branchId?: string | string[];
    supplierId?: string;
    status?: PurchaseReceiptStatus;
  },
) {
  const { page, limit, skip } = getPagination(query.page, query.limit);
  const where = {
    organizationId,
    // branchId may be a single explicit filter or a branch-scoped caller's allowed-set array —
    // see resolveBranchFilter in utils/branchAccess.ts, wired in from the controller.
    ...(query.branchId
      ? { branchId: Array.isArray(query.branchId) ? { in: query.branchId } : query.branchId }
      : {}),
    ...(query.supplierId ? { supplierId: query.supplierId } : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(query.search
      ? {
          OR: [
            { receiptNumber: { contains: query.search } },
            { supplier: { name: { contains: query.search } } },
          ],
        }
      : {}),
  };

  const [items, totalItems] = await prisma.$transaction([
    prisma.purchaseReceipt.findMany({
      where,
      include: {
        branch: true,
        supplier: true,
      },
      orderBy: {
        createdAt: "desc",
      },
      skip,
      take: limit,
    }),
    prisma.purchaseReceipt.count({ where }),
  ]);

  return {
    items,
    pagination: buildPagination(page, limit, totalItems),
  };
}

export async function createPurchase(
  organizationId: string,
  actorUserId: string,
  input: {
    branchId: string;
    supplierId?: string;
    receiptNumber?: string;
    invoiceDate?: Date;
    receivedAt?: Date;
    notes?: string;
    items: PurchaseItemInput[];
  },
) {
  await assertBranchInOrg(prisma, organizationId, input.branchId);

  if (input.supplierId) {
    await assertSupplierInOrg(prisma, organizationId, input.supplierId);
  }

  const prepared = await preparePurchaseItems(organizationId, input.items);

  const purchase = await prisma.purchaseReceipt.create({
    data: {
      organizationId,
      branchId: input.branchId,
      supplierId: input.supplierId ?? null,
      receiptNumber: input.receiptNumber ?? generateDocumentNumber("PR"),
      status: PurchaseReceiptStatus.DRAFT,
      invoiceDate: input.invoiceDate,
      receivedAt: input.receivedAt,
      notes: input.notes ?? null,
      createdById: actorUserId,
      subtotal: prepared.totals.subtotal,
      taxTotal: prepared.totals.taxTotal,
      discountTotal: prepared.totals.discountTotal,
      total: prepared.totals.total,
      items: {
        createMany: {
          data: prepared.items,
        },
      },
    },
    include: {
      items: true,
      supplier: true,
      branch: true,
    },
  });

  await syncEntityFieldTranslations(prisma, {
    organizationId,
    entityType: "PurchaseReceipt",
    entityId: purchase.id,
    fields: [{ fieldKey: "notes", value: input.notes }],
  });

  await createAuditLog(prisma, {
    organizationId,
    actorUserId,
    action: AuditAction.CREATE,
    entityType: "PurchaseReceipt",
    entityId: purchase.id,
    after: purchase,
  });

  return purchase;
}

export async function getPurchaseById(organizationId: string, purchaseId: string) {
  const purchase = await prisma.purchaseReceipt.findFirst({
    where: {
      id: purchaseId,
      organizationId,
    },
    include: {
      supplier: true,
      branch: true,
      items: {
        include: {
          product: true,
          variant: true,
        },
      },
    },
  });

  if (!purchase) {
    throw ApiError.notFound("Purchase receipt not found");
  }

  return purchase;
}

export async function updatePurchase(
  organizationId: string,
  purchaseId: string,
  actorUserId: string,
  input: {
    branchId?: string;
    supplierId?: string;
    receiptNumber?: string;
    invoiceDate?: Date;
    receivedAt?: Date;
    notes?: string;
    items?: PurchaseItemInput[];
  },
) {
  const existing = await getPurchaseById(organizationId, purchaseId);

  if (existing.status !== PurchaseReceiptStatus.DRAFT) {
    throw ApiError.badRequest("Only draft purchase receipts can be updated");
  }

  if (input.branchId) {
    await assertBranchInOrg(prisma, organizationId, input.branchId);
  }

  if (input.supplierId) {
    await assertSupplierInOrg(prisma, organizationId, input.supplierId);
  }

  const prepared = input.items ? await preparePurchaseItems(organizationId, input.items) : null;

  await prisma.$transaction(async (tx) => {
    // Bug fix: this used to be a plain `tx.purchaseReceipt.update({where: {id: purchaseId}})` with
    // no status predicate — a concurrent `postPurchase` that had already moved the receipt out of
    // DRAFT between the check above and this write would be silently overridden, rewriting
    // items/totals on a receipt that's already POSTED (with stock already credited for the OLD
    // quantities). Guarded the same way `postPurchase` already guards its own DRAFT -> POSTED
    // transition: atomic `updateMany` re-checking status at write time, conflict if it no longer
    // matches. `postPurchase` additionally re-reads items fresh inside its own transaction after
    // its claim (see below), so this and that fix close both directions of the same race.
    const { count } = await tx.purchaseReceipt.updateMany({
      where: { id: purchaseId, organizationId, status: PurchaseReceiptStatus.DRAFT },
      data: {
        ...(input.branchId ? { branchId: input.branchId } : {}),
        ...(input.supplierId !== undefined ? { supplierId: input.supplierId || null } : {}),
        ...(input.receiptNumber ? { receiptNumber: input.receiptNumber } : {}),
        ...(input.invoiceDate !== undefined ? { invoiceDate: input.invoiceDate } : {}),
        ...(input.receivedAt !== undefined ? { receivedAt: input.receivedAt } : {}),
        ...(input.notes !== undefined ? { notes: input.notes || null } : {}),
        ...(prepared
          ? {
              subtotal: prepared.totals.subtotal,
              taxTotal: prepared.totals.taxTotal,
              discountTotal: prepared.totals.discountTotal,
              total: prepared.totals.total,
            }
          : {}),
      },
    });

    if (count === 0) {
      throw ApiError.conflict(
        "Purchase receipt is no longer draft — it may have changed status concurrently and can no longer be edited",
      );
    }

    if (prepared) {
      await tx.purchaseReceiptItem.deleteMany({
        where: {
          purchaseReceiptId: purchaseId,
        },
      });

      await tx.purchaseReceiptItem.createMany({
        data: prepared.items.map((item) => ({
          purchaseReceiptId: purchaseId,
          ...item,
        })),
      });
    }

    await syncEntityFieldTranslations(tx, {
      organizationId,
      entityType: "PurchaseReceipt",
      entityId: purchaseId,
      fields: [{ fieldKey: "notes", value: input.notes ?? existing.notes }],
    });
  }, INTERACTIVE_TRANSACTION_OPTIONS);

  const updated = await getPurchaseById(organizationId, purchaseId);

  await createAuditLog(prisma, {
    organizationId,
    actorUserId,
    action: AuditAction.UPDATE,
    entityType: "PurchaseReceipt",
    entityId: updated.id,
    before: existing,
    after: updated,
  });

  return updated;
}

export async function postPurchase(organizationId: string, purchaseId: string, actorUserId: string) {
  const purchase = await getPurchaseById(organizationId, purchaseId);

  if (purchase.status === PurchaseReceiptStatus.POSTED) {
    throw ApiError.badRequest("Purchase receipt has already been posted");
  }

  if (purchase.status !== PurchaseReceiptStatus.DRAFT) {
    throw ApiError.badRequest("Only draft purchase receipts can be posted");
  }

  const posted = await runStockTransaction(async (tx) => {
    // Bug fixed: same TOCTOU race already fixed in this session's sales-orders/stock-transfers
    // work — this used to apply every item's stock movement FIRST and only write DRAFT -> POSTED
    // at the end, guarded only by a pre-transaction status snapshot. Two concurrent posts of the
    // same DRAFT receipt (double-click, or two staff members) would both pass that stale check and
    // both apply PURCHASE movements — double-crediting the incoming stock. Claim the transition
    // atomically first via `updateMany` so a second concurrent caller gets a conflict instead.
    const { count } = await tx.purchaseReceipt.updateMany({
      where: { id: purchaseId, organizationId, status: PurchaseReceiptStatus.DRAFT },
      data: {
        status: PurchaseReceiptStatus.POSTED,
        receivedAt: purchase.receivedAt ?? new Date(),
      },
    });

    if (count === 0) {
      throw ApiError.conflict("Purchase receipt is no longer draft — it may have already been posted");
    }

    // Bug fix: re-read the receipt's CURRENT items/branch inside the transaction, right after the
    // atomic claim above, instead of using `purchase` (read before this transaction started). If a
    // concurrent PATCH /purchases/:id edited quantities/cost/branch between that outer read and
    // this claim succeeding, `purchase.items`/`purchase.branchId` would be stale — crediting
    // incoming stock for quantities that no longer match what PurchaseReceiptItem actually holds.
    // See sales-orders.service.ts's confirmSalesOrder for the fuller rationale behind this same
    // pattern; updatePurchase's own atomic CAS guard closes the other half of this race (an edit
    // landing after this claim now correctly fails instead of overwriting an already-POSTED
    // receipt's items post-hoc).
    const updated = await tx.purchaseReceipt.findUniqueOrThrow({
      where: { id: purchaseId },
      include: {
        supplier: true,
        branch: true,
        items: true,
      },
    });

    for (const item of updated.items) {
      await applyStockMovement(tx, {
        organizationId,
        branchId: updated.branchId,
        variantId: item.variantId,
        movementType: StockMovementType.PURCHASE,
        referenceType: ReferenceType.PURCHASE_RECEIPT,
        referenceId: updated.id,
        quantityDelta: item.quantity,
        unitCost: item.unitCost,
        note: updated.notes ?? undefined,
        batchNumber: item.batchNumber ?? undefined,
        expiryDate: item.expiryDate ?? undefined,
        createdById: actorUserId,
      });
    }

    await createAuditLog(tx, {
      organizationId,
      actorUserId,
      action: AuditAction.STOCK_POST,
      entityType: "PurchaseReceipt",
      entityId: purchase.id,
      before: purchase,
      after: updated,
    });

    return updated;
  }, INTERACTIVE_TRANSACTION_OPTIONS);

  return posted;
}
