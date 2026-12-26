"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.listGoodsDisputes = listGoodsDisputes;
exports.resolveGoodsDispute = resolveGoodsDispute;
/** What NearCart has to decide between a driver and a shop. */
const client_1 = require("@prisma/client");
const prisma_1 = require("../../config/prisma");
const ApiError_1 = require("../../utils/ApiError");
const driverAssignment_1 = require("../../utils/driverAssignment");
const pagination_1 = require("../../utils/pagination");
const audit_service_1 = require("../audit/audit.service");
const goods_payments_ledger_1 = require("./goods-payments.ledger");
const goods_payments_messages_1 = require("./goods-payments.messages");
const goods_payments_rules_1 = require("./goods-payments.rules");
const shopTitle_1 = require("../../utils/shopTitle");
const include = {
    branch: { select: { name: true, phone: true, organization: { select: { name: true } } } },
    driver: { select: { id: true, fullName: true, phone: true } },
    salesOrder: { select: { id: true, orderNumber: true, status: true, assignedDriverId: true, assignedAt: true } },
    events: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
};
/** Whether the driver paid can only be decided while the shop has not said "received". */
function outcomesFor(row) {
    const paid = row.status === client_1.GoodsPaymentStatus.RECEIVED ? [] : [client_1.GoodsResolution.PAID, client_1.GoodsResolution.NOT_PAID];
    return row.refundStatus ? [...paid, client_1.GoodsResolution.REFUNDED, client_1.GoodsResolution.NOT_REFUNDED] : paid;
}
function view(row) {
    return {
        id: row.id,
        reason: row.disputeReason,
        since: row.disputedAt?.toISOString() ?? null,
        ...(0, goods_payments_rules_1.paymentFields)(row),
        order: { id: row.salesOrder.id, orderNumber: row.salesOrder.orderNumber, status: row.salesOrder.status },
        shop: { branchId: row.branchId, name: (0, shopTitle_1.shopTitle)(row.branch), organizationName: row.branch.organization.name, phone: row.branch.phone },
        driver: row.driver,
        outcomes: row.disputedAt ? outcomesFor(row) : [],
        resolution: row.resolution ? { outcome: row.resolution, note: row.resolutionNote, at: row.resolvedAt?.toISOString() ?? null } : null,
        events: row.events.map((event) => ({
            type: event.type, side: event.side, amount: Number(event.amount), note: event.note, createdAt: event.createdAt.toISOString(),
        })),
    };
}
async function listGoodsDisputes(query) {
    const { page, limit, skip } = (0, pagination_1.getPagination)(query.page, query.limit);
    const where = { disputedAt: { not: null } };
    const [rows, total] = await Promise.all([
        prisma_1.prisma.goodsPayment.findMany({ where, include, orderBy: [{ disputedAt: "asc" }, { id: "asc" }], skip, take: limit }),
        prisma_1.prisma.goodsPayment.count({ where }),
    ]);
    return { items: rows.map(view), pagination: (0, pagination_1.buildPagination)(page, limit, total) };
}
/** What the decision changes on the payment. */
function applyOutcome(row, outcome, now) {
    switch (outcome) {
        case client_1.GoodsResolution.PAID:
            // The shop has the money, so an open refund is the shop's to give.
            return {
                status: client_1.GoodsPaymentStatus.RECEIVED, answeredAt: now,
                ...(row.refundStatus ? { refundStatus: client_1.GoodsRefundStatus.DUE, refundDueAt: now } : {}),
            };
        case client_1.GoodsResolution.NOT_PAID: {
            const order = row.salesOrder;
            const hasGoods = !row.refundStatus &&
                (order.status === client_1.SalesOrderStatus.OUT_FOR_DELIVERY || order.status === client_1.SalesOrderStatus.DELIVERED) &&
                order.assignedDriverId === row.driverId &&
                (0, driverAssignment_1.driverAssignmentKey)(order.assignedAt) === row.assignmentKey;
            return hasGoods
                ? { status: client_1.GoodsPaymentStatus.DUE, method: null, paidAt: null, answeredAt: null, batchId: null, batchAmount: null, batchOrders: null }
                : { status: client_1.GoodsPaymentStatus.NOT_RECEIVED, refundStatus: null };
        }
        case client_1.GoodsResolution.REFUNDED:
            return { status: client_1.GoodsPaymentStatus.RECEIVED, refundStatus: client_1.GoodsRefundStatus.RECEIVED, refundAnsweredAt: now };
        case client_1.GoodsResolution.NOT_REFUNDED:
            return { status: client_1.GoodsPaymentStatus.RECEIVED, refundStatus: client_1.GoodsRefundStatus.DUE, refundDueAt: now, refundGivenAt: null, refundGivenById: null };
    }
}
function describe(row, outcome, after) {
    const money = (0, goods_payments_rules_1.rupees)(row.amount);
    const shop = (0, shopTitle_1.shopTitle)(row.branch);
    const driver = row.driver.fullName;
    if (after.refundStatus === client_1.GoodsRefundStatus.DUE)
        return { shop: `Give ${money} back to ${driver}.`, driver: `${shop} must give you ${money} back.` };
    if (outcome === client_1.GoodsResolution.REFUNDED)
        return { shop: `${driver} got the ${money} back.`, driver: `You got the ${money} back from ${shop}.` };
    if (outcome === client_1.GoodsResolution.PAID)
        return { shop: `${driver} paid you ${money}.`, driver: `You paid ${shop} ${money}.` };
    return after.status === client_1.GoodsPaymentStatus.DUE
        ? { shop: `${driver} still has to pay you ${money}.`, driver: `You still have to pay ${shop} ${money}.` }
        : { shop: `${driver} did not pay ${money}. You don't have to give anything back.`, driver: `${shop} did not get ${money} from you, so nothing comes back.` };
}
async function resolveGoodsDispute(actorUserId, paymentId, input) {
    const row = await prisma_1.prisma.goodsPayment.findUnique({ where: { id: paymentId }, include });
    if (!row)
        throw ApiError_1.ApiError.notFound("Payment not found");
    if (!row.disputedAt) {
        // The same decision again, after a lost reply.
        if (row.resolution === input.outcome)
            return view(row);
        throw ApiError_1.ApiError.conflict("This was already decided", { code: "ALREADY_RESOLVED" });
    }
    if (!outcomesFor(row).includes(input.outcome)) {
        throw ApiError_1.ApiError.badRequest("This decision does not fit this payment", { code: "WRONG_OUTCOME", outcomes: outcomesFor(row) });
    }
    const now = new Date();
    const after = await prisma_1.prisma.$transaction(async (tx) => {
        const { count } = await tx.goodsPayment.updateMany({
            // Exactly the payment the decision was made on: the driver or shop may answer at this moment.
            where: { id: paymentId, disputedAt: { not: null }, updatedAt: row.updatedAt },
            data: {
                disputeReason: null, disputedAt: null,
                resolution: input.outcome, resolutionNote: input.note, resolvedAt: now, resolvedById: actorUserId,
            },
        });
        if (count === 0)
            throw ApiError_1.ApiError.conflict("This just changed. Open it again.", { code: "ALREADY_RESOLVED" });
        // Read again behind that write: the driver may have left with the goods since.
        const locked = await tx.goodsPayment.findUniqueOrThrow({ where: { id: paymentId }, include });
        await tx.goodsPayment.updateMany({ where: { id: paymentId }, data: applyOutcome(locked, input.outcome, now) });
        await (0, goods_payments_ledger_1.addGoodsPaymentEvent)(tx, row, {
            type: `RESOLVED_${input.outcome}`, side: client_1.GoodsPaymentSide.ADMIN, actorId: actorUserId, note: input.note,
        });
        const after = await tx.goodsPayment.findUniqueOrThrow({ where: { id: paymentId }, include });
        await (0, audit_service_1.createAuditLog)(tx, {
            organizationId: row.organizationId, actorUserId, action: client_1.AuditAction.UPDATE, entityType: "GoodsPayment", entityId: paymentId,
            before: { status: row.status, refundStatus: row.refundStatus }, after: { status: after.status, refundStatus: after.refundStatus },
            meta: { event: "GOODS_DISPUTE_RESOLVED", outcome: input.outcome, note: input.note, salesOrderId: row.salesOrderId },
        });
        return after;
    });
    const text = describe(row, input.outcome, after);
    const title = `NearCart decided about order #${row.salesOrder.orderNumber}`;
    (0, goods_payments_messages_1.tellShop)(row, "GOODS_RESOLVED", title, text.shop);
    (0, goods_payments_messages_1.tellDriver)(row, "GOODS_RESOLVED", title, text.driver);
    return view(after);
}
