/** What NearCart has to decide between a driver and a shop. */
import {
  AuditAction,
  type GoodsPayment,
  GoodsPaymentSide,
  GoodsPaymentStatus,
  GoodsRefundStatus,
  GoodsResolution,
  Prisma,
  SalesOrderStatus,
} from "@prisma/client";

import { prisma } from "../../config/prisma";
import { ApiError } from "../../utils/ApiError";
import { driverAssignmentKey } from "../../utils/driverAssignment";
import { buildPagination, getPagination } from "../../utils/pagination";
import { createAuditLog } from "../audit/audit.service";
import { addGoodsPaymentEvent } from "./goods-payments.ledger";
import { tellDriver, tellShop } from "./goods-payments.messages";
import { paymentFields, rupees } from "./goods-payments.rules";
import { shopTitle } from "../../utils/shopTitle";

const include = {
  branch: { select: { name: true, phone: true, organization: { select: { name: true } } } },
  driver: { select: { id: true, fullName: true, phone: true } },
  salesOrder: { select: { id: true, orderNumber: true, status: true, assignedDriverId: true, assignedAt: true } },
  events: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
} satisfies Prisma.GoodsPaymentInclude;
type Dispute = Prisma.GoodsPaymentGetPayload<{ include: typeof include }>;

/** Whether the driver paid can only be decided while the shop has not said "received". */
function outcomesFor(row: Pick<GoodsPayment, "status" | "refundStatus">): GoodsResolution[] {
  const paid = row.status === GoodsPaymentStatus.RECEIVED ? [] : [GoodsResolution.PAID, GoodsResolution.NOT_PAID];
  return row.refundStatus ? [...paid, GoodsResolution.REFUNDED, GoodsResolution.NOT_REFUNDED] : paid;
}

function view(row: Dispute) {
  return {
    id: row.id,
    reason: row.disputeReason,
    since: row.disputedAt?.toISOString() ?? null,
    ...paymentFields(row),
    order: { id: row.salesOrder.id, orderNumber: row.salesOrder.orderNumber, status: row.salesOrder.status },
    shop: { branchId: row.branchId, name: shopTitle(row.branch), organizationName: row.branch.organization.name, phone: row.branch.phone },
    driver: row.driver,
    outcomes: row.disputedAt ? outcomesFor(row) : [],
    resolution: row.resolution ? { outcome: row.resolution, note: row.resolutionNote, at: row.resolvedAt?.toISOString() ?? null } : null,
    events: row.events.map((event) => ({
      type: event.type, side: event.side, amount: Number(event.amount), note: event.note, createdAt: event.createdAt.toISOString(),
    })),
  };
}

export async function listGoodsDisputes(query: { page: number; limit: number }) {
  const { page, limit, skip } = getPagination(query.page, query.limit);
  const where = { disputedAt: { not: null } };
  const [rows, total] = await Promise.all([
    prisma.goodsPayment.findMany({ where, include, orderBy: [{ disputedAt: "asc" }, { id: "asc" }], skip, take: limit }),
    prisma.goodsPayment.count({ where }),
  ]);
  return { items: rows.map(view), pagination: buildPagination(page, limit, total) };
}

/** What the decision changes on the payment. */
function applyOutcome(row: Dispute, outcome: GoodsResolution, now: Date): Prisma.GoodsPaymentUpdateManyMutationInput {
  switch (outcome) {
    case GoodsResolution.PAID:
      // The shop has the money, so an open refund is the shop's to give.
      return {
        status: GoodsPaymentStatus.RECEIVED, answeredAt: now,
        ...(row.refundStatus ? { refundStatus: GoodsRefundStatus.DUE, refundDueAt: now } : {}),
      };
    case GoodsResolution.NOT_PAID: {
      const order = row.salesOrder;
      const hasGoods =
        !row.refundStatus &&
        (order.status === SalesOrderStatus.OUT_FOR_DELIVERY || order.status === SalesOrderStatus.DELIVERED) &&
        order.assignedDriverId === row.driverId &&
        driverAssignmentKey(order.assignedAt) === row.assignmentKey;
      return hasGoods
        ? { status: GoodsPaymentStatus.DUE, method: null, paidAt: null, answeredAt: null, batchId: null, batchAmount: null, batchOrders: null }
        : { status: GoodsPaymentStatus.NOT_RECEIVED, refundStatus: null };
    }
    case GoodsResolution.REFUNDED:
      return { status: GoodsPaymentStatus.RECEIVED, refundStatus: GoodsRefundStatus.RECEIVED, refundAnsweredAt: now };
    case GoodsResolution.NOT_REFUNDED:
      return { status: GoodsPaymentStatus.RECEIVED, refundStatus: GoodsRefundStatus.DUE, refundDueAt: now, refundGivenAt: null, refundGivenById: null };
  }
}

function describe(row: Dispute, outcome: GoodsResolution, after: GoodsPayment): { shop: string; driver: string } {
  const money = rupees(row.amount);
  const shop = shopTitle(row.branch);
  const driver = row.driver.fullName;
  if (after.refundStatus === GoodsRefundStatus.DUE) return { shop: `Give ${money} back to ${driver}.`, driver: `${shop} must give you ${money} back.` };
  if (outcome === GoodsResolution.REFUNDED) return { shop: `${driver} got the ${money} back.`, driver: `You got the ${money} back from ${shop}.` };
  if (outcome === GoodsResolution.PAID) return { shop: `${driver} paid you ${money}.`, driver: `You paid ${shop} ${money}.` };
  return after.status === GoodsPaymentStatus.DUE
    ? { shop: `${driver} still has to pay you ${money}.`, driver: `You still have to pay ${shop} ${money}.` }
    : { shop: `${driver} did not pay ${money}. You don't have to give anything back.`, driver: `${shop} did not get ${money} from you, so nothing comes back.` };
}

export async function resolveGoodsDispute(
  actorUserId: string,
  paymentId: string,
  input: { outcome: GoodsResolution; note: string },
) {
  const row = await prisma.goodsPayment.findUnique({ where: { id: paymentId }, include });
  if (!row) throw ApiError.notFound("Payment not found");
  if (!row.disputedAt) {
    // The same decision again, after a lost reply.
    if (row.resolution === input.outcome) return view(row);
    throw ApiError.conflict("This was already decided", { code: "ALREADY_RESOLVED" });
  }
  if (!outcomesFor(row).includes(input.outcome)) {
    throw ApiError.badRequest("This decision does not fit this payment", { code: "WRONG_OUTCOME", outcomes: outcomesFor(row) });
  }

  const now = new Date();
  const after = await prisma.$transaction(async (tx) => {
    const { count } = await tx.goodsPayment.updateMany({
      // Exactly the payment the decision was made on: the driver or shop may answer at this moment.
      where: { id: paymentId, disputedAt: { not: null }, updatedAt: row.updatedAt },
      data: {
        disputeReason: null, disputedAt: null,
        resolution: input.outcome, resolutionNote: input.note, resolvedAt: now, resolvedById: actorUserId,
      },
    });
    if (count === 0) throw ApiError.conflict("This just changed. Open it again.", { code: "ALREADY_RESOLVED" });
    // Read again behind that write: the driver may have left with the goods since.
    const locked = await tx.goodsPayment.findUniqueOrThrow({ where: { id: paymentId }, include });
    await tx.goodsPayment.updateMany({ where: { id: paymentId }, data: applyOutcome(locked, input.outcome, now) });
    await addGoodsPaymentEvent(tx, row, {
      type: `RESOLVED_${input.outcome}`, side: GoodsPaymentSide.ADMIN, actorId: actorUserId, note: input.note,
    });
    const after = await tx.goodsPayment.findUniqueOrThrow({ where: { id: paymentId }, include });
    await createAuditLog(tx, {
      organizationId: row.organizationId, actorUserId, action: AuditAction.UPDATE, entityType: "GoodsPayment", entityId: paymentId,
      before: { status: row.status, refundStatus: row.refundStatus }, after: { status: after.status, refundStatus: after.refundStatus },
      meta: { event: "GOODS_DISPUTE_RESOLVED", outcome: input.outcome, note: input.note, salesOrderId: row.salesOrderId },
    });
    return after;
  });

  const text = describe(row, input.outcome, after);
  const title = `NearCart decided about order #${row.salesOrder.orderNumber}`;
  tellShop(row, "GOODS_RESOLVED", title, text.shop);
  tellDriver(row, "GOODS_RESOLVED", title, text.driver);
  return view(after);
}
