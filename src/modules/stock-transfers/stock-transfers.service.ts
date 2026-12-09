import {
  AuditAction,
  ReferenceType,
  StockMovementType,
  StockTransferStatus,
} from "@prisma/client";

import { prisma } from "../../config/prisma";
import { toDecimal } from "../../utils/decimal";
import { ApiError } from "../../utils/ApiError";
import { syncEntityFieldTranslations } from "../../utils/entityFieldTranslations";
import { assertBranchInOrg, assertVariantInOrg } from "../../utils/guards";
import { generateDocumentNumber } from "../../utils/numbering";
import { buildPagination, getPagination } from "../../utils/pagination";
import { createAuditLog } from "../audit/audit.service";
import { applyStockMovement, runStockTransaction } from "../inventory/inventory.service";

interface StockTransferItemInput {
  productId: string;
  variantId: string;
  quantity: string | number;
  unitCost?: string | number;
}

const INTERACTIVE_TRANSACTION_OPTIONS = {
  maxWait: 10_000,
  timeout: 30_000,
} as const;

async function prepareTransferItems(organizationId: string, items: StockTransferItemInput[]) {
  const prepared = [];

  for (const item of items) {
    const variant = await assertVariantInOrg(prisma, organizationId, item.variantId);

    if (variant.productId !== item.productId) {
      throw ApiError.badRequest("Stock transfer item productId does not match the selected variant");
    }

    const quantity = toDecimal(item.quantity);

    if (quantity.lessThanOrEqualTo(0)) {
      throw ApiError.badRequest("Transfer quantity must be positive");
    }

    prepared.push({
      productId: item.productId,
      variantId: item.variantId,
      quantity,
      unitCost: item.unitCost !== undefined ? toDecimal(item.unitCost) : variant.costPrice,
    });
  }

  return prepared;
}

export async function listStockTransfers(
  organizationId: string,
  query: {
    page: number;
    limit: number;
    search?: string;
    fromBranchId?: string;
    toBranchId?: string;
    status?: StockTransferStatus;
    // Set by the controller for a branch-scoped caller who didn't pass an explicit
    // fromBranchId/toBranchId filter (see resolveBranchFilter in utils/branchAccess.ts) — narrows
    // to transfers touching any of the caller's allowed branches, on either side.
    accessibleBranchIds?: string[];
  },
) {
  const { page, limit, skip } = getPagination(query.page, query.limit);
  const where = {
    organizationId,
    ...(query.fromBranchId ? { fromBranchId: query.fromBranchId } : {}),
    ...(query.toBranchId ? { toBranchId: query.toBranchId } : {}),
    ...(query.accessibleBranchIds && !query.fromBranchId && !query.toBranchId
      ? {
          OR: [
            { fromBranchId: { in: query.accessibleBranchIds } },
            { toBranchId: { in: query.accessibleBranchIds } },
          ],
        }
      : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(query.search
      ? {
          transferNumber: { contains: query.search },
        }
      : {}),
  };

  const [items, totalItems] = await prisma.$transaction([
    prisma.stockTransfer.findMany({
      where,
      include: {
        fromBranch: true,
        toBranch: true,
      },
      orderBy: {
        createdAt: "desc",
      },
      skip,
      take: limit,
    }),
    prisma.stockTransfer.count({ where }),
  ]);

  return {
    items,
    pagination: buildPagination(page, limit, totalItems),
  };
}

export async function createStockTransfer(
  organizationId: string,
  actorUserId: string,
  input: {
    fromBranchId: string;
    toBranchId: string;
    transferNumber?: string;
    notes?: string;
    items: StockTransferItemInput[];
  },
) {
  if (input.fromBranchId === input.toBranchId) {
    throw ApiError.badRequest("Source and destination branch cannot be same");
  }

  await assertBranchInOrg(prisma, organizationId, input.fromBranchId);
  await assertBranchInOrg(prisma, organizationId, input.toBranchId);
  const items = await prepareTransferItems(organizationId, input.items);

  const transfer = await prisma.stockTransfer.create({
    data: {
      organizationId,
      fromBranchId: input.fromBranchId,
      toBranchId: input.toBranchId,
      transferNumber: input.transferNumber ?? generateDocumentNumber("TR"),
      status: StockTransferStatus.DRAFT,
      notes: input.notes ?? null,
      createdById: actorUserId,
      items: {
        create: items,
      },
    },
    include: {
      items: true,
      fromBranch: true,
      toBranch: true,
    },
  });

  await syncEntityFieldTranslations(prisma, {
    organizationId,
    entityType: "StockTransfer",
    entityId: transfer.id,
    fields: [{ fieldKey: "notes", value: input.notes }],
  });

  await createAuditLog(prisma, {
    organizationId,
    actorUserId,
    action: AuditAction.CREATE,
    entityType: "StockTransfer",
    entityId: transfer.id,
    after: transfer,
  });

  return transfer;
}

export async function getStockTransferById(organizationId: string, transferId: string) {
  const transfer = await prisma.stockTransfer.findFirst({
    where: {
      id: transferId,
      organizationId,
    },
    include: {
      fromBranch: true,
      toBranch: true,
      items: {
        include: {
          product: true,
          variant: true,
        },
      },
    },
  });

  if (!transfer) {
    throw ApiError.notFound("Stock transfer not found");
  }

  return transfer;
}

export async function updateStockTransfer(
  organizationId: string,
  transferId: string,
  actorUserId: string,
  input: {
    fromBranchId?: string;
    toBranchId?: string;
    transferNumber?: string;
    notes?: string;
    items?: StockTransferItemInput[];
  },
) {
  const existing = await getStockTransferById(organizationId, transferId);

  if (existing.status !== StockTransferStatus.DRAFT) {
    throw ApiError.badRequest("Only draft transfers can be updated");
  }

  const fromBranchId = input.fromBranchId ?? existing.fromBranchId;
  const toBranchId = input.toBranchId ?? existing.toBranchId;

  if (fromBranchId === toBranchId) {
    throw ApiError.badRequest("Source and destination branch cannot be same");
  }

  if (input.fromBranchId) {
    await assertBranchInOrg(prisma, organizationId, input.fromBranchId);
  }

  if (input.toBranchId) {
    await assertBranchInOrg(prisma, organizationId, input.toBranchId);
  }

  const items = input.items ? await prepareTransferItems(organizationId, input.items) : null;

  await prisma.$transaction(async (tx) => {
    // Bug fix: this used to be a plain `tx.stockTransfer.update({where: {id: transferId}})` with no
    // status predicate — a concurrent `approveStockTransfer` that had already moved the transfer out
    // of DRAFT between the check above and this write would be silently overridden, rewriting
    // items/branches on a transfer that's already APPROVED (with stock already moved for the OLD
    // quantities/branches). Guarded the same way `approveStockTransfer` already guards its own
    // DRAFT -> APPROVED transition: atomic `updateMany` re-checking status at write time, conflict
    // if it no longer matches. `approveStockTransfer` additionally re-reads items fresh inside its
    // own transaction after its claim (see below), so this and that fix close both directions of
    // the same race.
    const { count } = await tx.stockTransfer.updateMany({
      where: { id: transferId, organizationId, status: StockTransferStatus.DRAFT },
      data: {
        ...(input.fromBranchId ? { fromBranchId: input.fromBranchId } : {}),
        ...(input.toBranchId ? { toBranchId: input.toBranchId } : {}),
        ...(input.transferNumber ? { transferNumber: input.transferNumber } : {}),
        ...(input.notes !== undefined ? { notes: input.notes || null } : {}),
      },
    });

    if (count === 0) {
      throw ApiError.conflict(
        "Stock transfer is no longer draft — it may have changed status concurrently and can no longer be edited",
      );
    }

    if (items) {
      await tx.stockTransferItem.deleteMany({
        where: {
          stockTransferId: transferId,
        },
      });

      await tx.stockTransferItem.createMany({
        data: items.map((item) => ({
          stockTransferId: transferId,
          ...item,
        })),
      });
    }

    await syncEntityFieldTranslations(tx, {
      organizationId,
      entityType: "StockTransfer",
      entityId: transferId,
      fields: [{ fieldKey: "notes", value: input.notes ?? existing.notes }],
    });
  }, INTERACTIVE_TRANSACTION_OPTIONS);

  const updated = await getStockTransferById(organizationId, transferId);

  await createAuditLog(prisma, {
    organizationId,
    actorUserId,
    action: AuditAction.UPDATE,
    entityType: "StockTransfer",
    entityId: updated.id,
    before: existing,
    after: updated,
  });

  return updated;
}

export async function approveStockTransfer(organizationId: string, transferId: string, actorUserId: string) {
  const transfer = await getStockTransferById(organizationId, transferId);

  if (transfer.status !== StockTransferStatus.DRAFT) {
    throw ApiError.badRequest("Only draft transfers can be approved");
  }

  if (transfer.fromBranchId === transfer.toBranchId) {
    throw ApiError.badRequest("Source and destination branch cannot be same");
  }

  const approved = await runStockTransaction(async (tx) => {
    // Bug fixed: this used to apply both stock movements per item FIRST and only write the
    // DRAFT -> APPROVED status change at the very end, with no re-check of status at write time
    // (the guard above only checked a snapshot read before the transaction even opened). Two
    // concurrent approve calls on the same DRAFT transfer (e.g. a staff member double-clicking
    // Approve, or two staff members approving the same transfer at once) would both pass that
    // stale check and both apply TRANSFER_OUT/TRANSFER_IN movements — physically moving the stock
    // TWICE for what the UI shows as a single transfer. Fixed the same way this module's sibling
    // sales-orders.service.ts already fixes the identical race for confirm/mark-ready/deliver: an
    // atomic `updateMany` claims the DRAFT -> APPROVED transition FIRST, so a second concurrent
    // caller's `updateMany` matches 0 rows and gets a conflict instead of also moving stock.
    const { count } = await tx.stockTransfer.updateMany({
      where: { id: transferId, organizationId, status: StockTransferStatus.DRAFT },
      data: {
        status: StockTransferStatus.APPROVED,
        approvedAt: new Date(),
        approvedById: actorUserId,
      },
    });

    if (count === 0) {
      throw ApiError.conflict(
        "Stock transfer is no longer draft — it may have already been approved or cancelled",
      );
    }

    // Bug fix: re-read the transfer's CURRENT items/branches inside the transaction, right after
    // the atomic claim above, instead of using `transfer` (read before this transaction started).
    // If a concurrent PATCH /stock-transfers/:id edited quantities/branches between that outer read
    // and this claim succeeding, `transfer.items`/`fromBranchId`/`toBranchId` would be stale —
    // moving stock for quantities/branches that no longer match what StockTransferItem actually
    // holds. See sales-orders.service.ts's confirmSalesOrder for the fuller rationale behind this
    // same pattern; updateStockTransfer's own atomic CAS guard closes the other half of this race.
    const updated = await tx.stockTransfer.findUniqueOrThrow({
      where: { id: transferId },
      include: { items: true },
    });

    for (const item of updated.items) {
      await applyStockMovement(tx, {
        organizationId,
        branchId: updated.fromBranchId,
        variantId: item.variantId,
        movementType: StockMovementType.TRANSFER_OUT,
        referenceType: ReferenceType.STOCK_TRANSFER,
        referenceId: updated.id,
        quantityDelta: toDecimal(item.quantity).negated(),
        unitCost: item.unitCost ?? undefined,
        note: updated.notes ?? undefined,
        createdById: actorUserId,
      });

      await applyStockMovement(tx, {
        organizationId,
        branchId: updated.toBranchId,
        variantId: item.variantId,
        movementType: StockMovementType.TRANSFER_IN,
        referenceType: ReferenceType.STOCK_TRANSFER,
        referenceId: updated.id,
        quantityDelta: item.quantity,
        unitCost: item.unitCost ?? undefined,
        note: updated.notes ?? undefined,
        createdById: actorUserId,
      });
    }

    await createAuditLog(tx, {
      organizationId,
      actorUserId,
      action: AuditAction.TRANSFER_APPROVE,
      entityType: "StockTransfer",
      entityId: transfer.id,
      before: transfer,
      after: updated,
    });

    return updated;
  }, INTERACTIVE_TRANSACTION_OPTIONS);

  return approved;
}

export async function cancelStockTransfer(organizationId: string, transferId: string, actorUserId: string) {
  const transfer = await getStockTransferById(organizationId, transferId);

  if (transfer.status !== StockTransferStatus.DRAFT) {
    throw ApiError.badRequest("Only draft transfers can be cancelled");
  }

  // Bug fixed: same TOCTOU race as approveStockTransfer above — this used to be an unconditional
  // update after only a pre-transaction status check. A cancel racing an approve (both reading
  // DRAFT before either write lands) could have this unconditional update overwrite an
  // already-APPROVED transfer — whose stock has already been physically moved between branches —
  // back to CANCELLED, leaving the record permanently misrepresenting a transfer that did happen.
  // Guarded with the same atomic-`updateMany`-then-conflict pattern used throughout this codebase.
  const { count } = await prisma.stockTransfer.updateMany({
    where: { id: transferId, organizationId, status: StockTransferStatus.DRAFT },
    data: {
      status: StockTransferStatus.CANCELLED,
    },
  });

  if (count === 0) {
    throw ApiError.conflict(
      "Stock transfer is no longer draft — it may have already been approved or cancelled",
    );
  }

  const cancelled = await prisma.stockTransfer.findUniqueOrThrow({ where: { id: transferId } });

  await createAuditLog(prisma, {
    organizationId,
    actorUserId,
    action: AuditAction.UPDATE,
    entityType: "StockTransfer",
    entityId: transfer.id,
    before: transfer,
    after: cancelled,
  });

  return cancelled;
}
