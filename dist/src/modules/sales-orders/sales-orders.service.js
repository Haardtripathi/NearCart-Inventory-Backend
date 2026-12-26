"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ACTIVE_DRIVER_ORDER_STATUSES = exports.FINISHED_BY_DRIVER_STATUSES = exports.STALE_READY_ORDER_MAX_AGE_MS = void 0;
exports.isWithinAutoDispatchWindow = isWithinAutoDispatchWindow;
exports.returnOrderStock = returnOrderStock;
exports.listSalesOrders = listSalesOrders;
exports.createSalesOrder = createSalesOrder;
exports.getSalesOrderById = getSalesOrderById;
exports.withStockLeft = withStockLeft;
exports.updateSalesOrder = updateSalesOrder;
exports.confirmSalesOrder = confirmSalesOrder;
exports.rejectSalesOrder = rejectSalesOrder;
exports.cancelSalesOrder = cancelSalesOrder;
exports.deliverSalesOrder = deliverSalesOrder;
exports.computeDriverFare = computeDriverFare;
exports.parseDeliveryAddressCoords = parseDeliveryAddressCoords;
exports.parseDeclinedDriverIds = parseDeclinedDriverIds;
exports.findNearestFreeDriver = findNearestFreeDriver;
exports.findNearestUnassignedOrderForDriver = findNearestUnassignedOrderForDriver;
exports.describeAutoAssignFailure = describeAutoAssignFailure;
exports.autoAssignFailureSentence = autoAssignFailureSentence;
exports.notifyStaffOfAutoAssignFailure = notifyStaffOfAutoAssignFailure;
exports.notifyStaffOwnDriverNeeded = notifyStaffOwnDriverNeeded;
exports.markSalesOrderReady = markSalesOrderReady;
exports.dispatchSalesOrder = dispatchSalesOrder;
exports.getDriverReplacement = getDriverReplacement;
exports.replaceSalesOrderDriver = replaceSalesOrderDriver;
exports.assignDriverToSalesOrder = assignDriverToSalesOrder;
exports.roundMoney = roundMoney;
exports.recomputeLine = recomputeLine;
exports.sumLines = sumLines;
exports.computeProposedAmountPayable = computeProposedAmountPayable;
exports.proposePartialFulfilment = proposePartialFulfilment;
exports.acceptPartialFulfilment = acceptPartialFulfilment;
exports.declinePartialFulfilment = declinePartialFulfilment;
exports.expirePartialFulfilment = expirePartialFulfilment;
const node_crypto_1 = require("node:crypto");
const client_1 = require("@prisma/client");
const prisma_1 = require("../../config/prisma");
const env_1 = require("../../config/env");
const decimal_1 = require("../../utils/decimal");
const ApiError_1 = require("../../utils/ApiError");
const addItems_1 = require("../../utils/addItems");
const entityFieldTranslations_1 = require("../../utils/entityFieldTranslations");
const guards_1 = require("../../utils/guards");
const json_1 = require("../../utils/json");
const numbering_1 = require("../../utils/numbering");
const pagination_1 = require("../../utils/pagination");
const orderPayment_1 = require("../../utils/orderPayment");
const partialFulfilment_1 = require("../../utils/partialFulfilment");
const orderWishes_1 = require("../../utils/orderWishes");
const photoItems_1 = require("../../utils/photoItems");
const audit_service_1 = require("../audit/audit.service");
const add_items_service_1 = require("./add-items.service");
const replacements_service_1 = require("./replacements.service");
const inventory_service_1 = require("../inventory/inventory.service");
const order_event_webhook_service_1 = require("../../services/order-event-webhook.service");
const push_notification_service_1 = require("../../services/push-notification.service");
const notifications_service_1 = require("../notifications/notifications.service");
const dispatch_service_1 = require("../dispatch/dispatch.service");
const goods_payments_ledger_1 = require("../goods-payments/goods-payments.ledger");
const goods_payments_rules_1 = require("../goods-payments/goods-payments.rules");
const driver_ratings_service_1 = require("../drivers/driver-ratings.service");
const deliveryWindow_1 = require("../../utils/deliveryWindow");
/**
 * Automatic dispatch (the dispatch tick, a driver coming online, a decline/timeout re-match) only
 * tries READY orders packed within this window — measured from readyAt, falling back to createdAt
 * for rows that predate it. Older ones are only dispatched when the shop asks again ("Find a
 * driver"), which considers that order whatever its age (see dispatchAndReport).
 */
exports.STALE_READY_ORDER_MAX_AGE_MS = 24 * 60 * 60 * 1000;
function isWithinAutoDispatchWindow(order, now = Date.now()) {
    return (order.readyAt ?? order.createdAt).getTime() >= now - exports.STALE_READY_ORDER_MAX_AGE_MS;
}
const INTERACTIVE_TRANSACTION_OPTIONS = {
    maxWait: 10_000,
    timeout: 30_000,
};
async function prepareSalesOrderItems(organizationId, items) {
    let subtotal = (0, decimal_1.toDecimal)(0);
    let taxTotal = (0, decimal_1.toDecimal)(0);
    let discountTotal = (0, decimal_1.toDecimal)(0);
    let total = (0, decimal_1.toDecimal)(0);
    const preparedItems = [];
    for (const item of items) {
        const variant = await (0, guards_1.assertVariantInOrg)(prisma_1.prisma, organizationId, item.variantId);
        if (variant.productId !== item.productId) {
            throw ApiError_1.ApiError.badRequest("Sales order item productId does not match the selected variant");
        }
        const quantity = (0, decimal_1.toDecimal)(item.quantity);
        const unitPrice = (0, decimal_1.toDecimal)(item.unitPrice ?? variant.sellingPrice);
        const taxRate = (0, decimal_1.toDecimal)(item.taxRate ?? 0);
        const discountAmount = (0, decimal_1.toDecimal)(item.discountAmount ?? 0);
        if (quantity.lessThanOrEqualTo(0)) {
            throw ApiError_1.ApiError.badRequest("Sales quantities must be positive");
        }
        if (unitPrice.isNegative()) {
            throw ApiError_1.ApiError.badRequest("Unit price cannot be negative");
        }
        // Loose goods are sold as 0.4167 kg: keep the money in whole paise.
        const lineBase = quantity.mul(unitPrice).toDecimalPlaces(2);
        if (taxRate.isNegative() || taxRate.greaterThan(100)) {
            throw ApiError_1.ApiError.badRequest("Tax rate must be between 0 and 100");
        }
        if (discountAmount.isNegative() || discountAmount.greaterThan(lineBase)) {
            throw ApiError_1.ApiError.badRequest("Discount cannot be more than the price of the item");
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
            productNameSnapshot: variant.product.name,
            variantNameSnapshot: variant.name,
            skuSnapshot: variant.sku,
            quantity,
            unitPrice,
            taxRate,
            taxAmount,
            discountAmount,
            lineTotal,
            metadata: (0, json_1.toNullableJsonValue)(item.metadata),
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
const EDITABLE_ORDER_STATUSES = [client_1.SalesOrderStatus.DRAFT, client_1.SalesOrderStatus.PENDING];
const DELIVERED_OR_RETURNED_STATUSES = [
    client_1.SalesOrderStatus.DELIVERED,
    client_1.SalesOrderStatus.RETURNED,
];
const CLOSED_ORDER_STATUSES = [client_1.SalesOrderStatus.CANCELLED, client_1.SalesOrderStatus.REJECTED];
const CANCELLABLE_STOCK_REVERSAL_STATUSES = [
    client_1.SalesOrderStatus.CONFIRMED,
    client_1.SalesOrderStatus.READY,
    client_1.SalesOrderStatus.OUT_FOR_DELIVERY,
];
const DELIVERABLE_ORDER_STATUSES = [
    client_1.SalesOrderStatus.CONFIRMED,
    client_1.SalesOrderStatus.READY,
    client_1.SalesOrderStatus.OUT_FOR_DELIVERY,
];
function ensureEditableStatus(status) {
    if (!EDITABLE_ORDER_STATUSES.includes(status)) {
        throw ApiError_1.ApiError.badRequest("Only draft or pending sales orders can be edited");
    }
}
/**
 * The ONE place a sales order's stock is deducted. Extracted out of `confirmSalesOrder` (which
 * still calls it, unchanged in behaviour) so the partial-fulfilment accept path — which confirms
 * an order whose items have just been reduced, inside the very same transaction — can reuse it
 * instead of growing a second, drifting copy of the same ledger write.
 *
 * Callers MUST pass items they read back inside their own transaction AFTER atomically claiming
 * the status transition, never a pre-transaction snapshot: the quantities deducted here are what
 * a later cancel reverses, so deducting a stale quantity silently desyncs the immutable ledger
 * from the order (see confirmSalesOrder's own comment for the race this closes).
 */
async function deductStockForSalesOrder(tx, params) {
    // No stock to move for a product that is untracked or was deleted after the customer ordered it.
    // Letting either fail here left the shop with an order it could never confirm.
    const counted = new Set((await tx.productVariant.findMany({
        where: {
            id: { in: params.order.items.map((item) => item.variantId) },
            deletedAt: null,
            product: { deletedAt: null, trackInventory: true },
        },
        select: { id: true },
    })).map((variant) => variant.id));
    for (const item of params.order.items) {
        if (!counted.has(item.variantId))
            continue;
        await (0, inventory_service_1.applyStockMovement)(tx, {
            organizationId: params.organizationId,
            branchId: params.order.branchId,
            variantId: item.variantId,
            movementType: client_1.StockMovementType.SALE,
            referenceType: client_1.ReferenceType.SALES_ORDER,
            referenceId: params.order.id,
            quantityDelta: (0, decimal_1.toDecimal)(item.quantity).negated(),
            unitCost: item.variant.costPrice ?? undefined,
            note: params.order.notes ?? undefined,
            createdById: params.actorUserId ?? undefined,
        });
    }
}
/**
 * Puts back exactly what the ledger says this order took: nothing for a product that was not
 * tracked at confirm time. A product deleted since then has no stock left to restore (and used to
 * make the order impossible to cancel).
 */
async function returnOrderStock(tx, params) {
    const { organizationId, order } = params;
    const taken = new Map();
    const movements = await tx.inventoryLedger.findMany({
        where: {
            organizationId,
            referenceType: client_1.ReferenceType.SALES_ORDER,
            referenceId: order.id,
            variant: { deletedAt: null, product: { deletedAt: null } },
        },
        select: { variantId: true, quantityDelta: true },
    });
    for (const movement of movements) {
        taken.set(movement.variantId, (0, decimal_1.toDecimal)(taken.get(movement.variantId)).minus(movement.quantityDelta));
    }
    for (const [variantId, quantity] of taken) {
        if (quantity.lessThanOrEqualTo(0))
            continue;
        await (0, inventory_service_1.applyStockMovement)(tx, {
            organizationId,
            branchId: order.branchId,
            variantId,
            movementType: client_1.StockMovementType.SALE_CANCEL,
            referenceType: client_1.ReferenceType.SALES_ORDER,
            referenceId: order.id,
            quantityDelta: quantity,
            allowUntracked: true,
            unitCost: order.items.find((item) => item.variantId === variantId)?.variant.costPrice ?? undefined,
            note: params.note,
            createdById: params.actorUserId ?? undefined,
        });
    }
}
async function listSalesOrders(organizationId, query) {
    const { page, limit, skip } = (0, pagination_1.getPagination)(query.page, query.limit);
    const where = {
        organizationId,
        // branchId may be a single explicit filter or a branch-scoped caller's allowed-set array —
        // see resolveBranchFilter in utils/branchAccess.ts, wired in from the controller.
        ...(query.branchId
            ? { branchId: Array.isArray(query.branchId) ? { in: query.branchId } : query.branchId }
            : {}),
        ...(query.customerId ? { customerId: query.customerId } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...(query.paymentStatus ? { paymentStatus: query.paymentStatus } : {}),
        ...(query.source ? { source: query.source } : {}),
        ...(query.search
            ? {
                OR: [
                    { orderNumber: { contains: query.search } },
                    { externalOrderNumber: { contains: query.search } },
                    { customer: { phone: { contains: query.search } } },
                    { customer: { name: { contains: query.search } } },
                ],
            }
            : {}),
    };
    const [items, totalItems] = await prisma_1.prisma.$transaction([
        prisma_1.prisma.salesOrder.findMany({
            where,
            include: {
                branch: true,
                customer: true,
                assignedDriver: {
                    select: { id: true, fullName: true, phone: true, vehicleType: true },
                },
            },
            orderBy: {
                createdAt: "desc",
            },
            skip,
            take: limit,
        }),
        prisma_1.prisma.salesOrder.count({ where }),
    ]);
    return {
        items,
        pagination: (0, pagination_1.buildPagination)(page, limit, totalItems),
    };
}
async function createSalesOrder(organizationId, actorUserId, input) {
    await (0, guards_1.assertBranchInOrg)(prisma_1.prisma, organizationId, input.branchId);
    if (input.customerId) {
        await (0, guards_1.assertCustomerInOrg)(prisma_1.prisma, organizationId, input.customerId);
    }
    const prepared = await prepareSalesOrderItems(organizationId, input.items);
    const order = await prisma_1.prisma.salesOrder.create({
        data: {
            organizationId,
            branchId: input.branchId,
            customerId: input.customerId ?? null,
            orderNumber: input.orderNumber ?? (0, numbering_1.generateDocumentNumber)("SO"),
            source: input.source ?? client_1.OrderSource.APP,
            status: input.status ?? client_1.SalesOrderStatus.PENDING,
            paymentStatus: input.paymentStatus ?? client_1.PaymentStatus.UNPAID,
            notes: input.notes ?? null,
            // No confirmationDeadlineAt: the shop typed this order itself, so nobody is waiting for its
            // answer. It used to be rejected by the sweep after ten minutes, also when it was paid.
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
            branch: true,
            customer: true,
        },
    });
    await (0, entityFieldTranslations_1.syncEntityFieldTranslations)(prisma_1.prisma, {
        organizationId,
        entityType: "SalesOrder",
        entityId: order.id,
        fields: [{ fieldKey: "notes", value: input.notes }],
    });
    for (const item of order.items) {
        await (0, entityFieldTranslations_1.syncEntityFieldTranslations)(prisma_1.prisma, {
            organizationId,
            entityType: "SalesOrderItem",
            entityId: item.id,
            fields: [
                { fieldKey: "productNameSnapshot", value: item.productNameSnapshot },
                { fieldKey: "variantNameSnapshot", value: item.variantNameSnapshot },
            ],
        });
    }
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        organizationId,
        actorUserId,
        action: client_1.AuditAction.CREATE,
        entityType: "SalesOrder",
        entityId: order.id,
        after: order,
    });
    if (!input.handedOver)
        return order;
    try {
        await confirmSalesOrder(organizationId, order.id, actorUserId);
    }
    catch (error) {
        // Not enough stock, most likely. No order may stay behind, or trying again makes two.
        await prisma_1.prisma.$transaction([
            prisma_1.prisma.salesOrderItem.deleteMany({ where: { salesOrderId: order.id } }),
            prisma_1.prisma.salesOrder.deleteMany({ where: { id: order.id, status: { in: EDITABLE_ORDER_STATUSES } } }),
        ]);
        throw error;
    }
    await deliverSalesOrder(organizationId, order.id, actorUserId);
    return getSalesOrderById(organizationId, order.id);
}
async function getSalesOrderById(organizationId, orderId) {
    const order = await prisma_1.prisma.salesOrder.findFirst({
        where: {
            id: orderId,
            organizationId,
        },
        include: {
            branch: true,
            customer: true,
            items: {
                include: {
                    product: true,
                    variant: true,
                },
            },
            assignedDriver: {
                select: { id: true, fullName: true, phone: true, vehicleType: true },
            },
        },
    });
    if (!order) {
        throw ApiError_1.ApiError.notFound("Sales order not found");
    }
    return order;
}
/**
 * How much of each item the branch has left, while the shop still has to answer the order: it sees
 * what is short before it taps "Confirm". Null when that can't stop it (stock isn't counted, or may
 * go below zero), and left out once the customer has been asked about a shorter order.
 */
async function withStockLeft(order) {
    if (!EDITABLE_ORDER_STATUSES.includes(order.status) || (0, partialFulfilment_1.parsePartialFulfilment)(order.deliveryAddress))
        return order;
    const balances = await prisma_1.prisma.inventoryBalance.findMany({
        where: { organizationId: order.organizationId, branchId: order.branchId, variantId: { in: order.items.map((item) => item.variantId) } },
        select: { variantId: true, onHand: true, reserved: true },
    });
    const left = new Map(balances.map((balance) => [balance.variantId, Math.max(0, Number(balance.onHand) - Number(balance.reserved))]));
    return {
        ...order,
        items: order.items.map((item) => ({
            ...item,
            stockLeft: item.product.trackInventory && !item.product.allowNegativeStock && !item.product.deletedAt ? (left.get(item.variantId) ?? 0) : null,
        })),
    };
}
async function updateSalesOrder(organizationId, orderId, actorUserId, input) {
    const existing = await getSalesOrderById(organizationId, orderId);
    ensureEditableStatus(existing.status);
    (0, add_items_service_1.assertCustomerNotAddingItems)(existing);
    if (input.branchId) {
        await (0, guards_1.assertBranchInOrg)(prisma_1.prisma, organizationId, input.branchId);
    }
    if (input.customerId) {
        await (0, guards_1.assertCustomerInOrg)(prisma_1.prisma, organizationId, input.customerId);
    }
    if (input.status && !EDITABLE_ORDER_STATUSES.includes(input.status)) {
        throw ApiError_1.ApiError.badRequest("Only DRAFT or PENDING are allowed in update flow");
    }
    const prepared = input.items ? await prepareSalesOrderItems(organizationId, input.items) : null;
    await prisma_1.prisma.$transaction(async (tx) => {
        // Bug fix: this used to be a plain `tx.salesOrder.update({where: {id: orderId}})` with no
        // status predicate — so a concurrent confirm/reject/cancel that had already moved the order out
        // of DRAFT/PENDING between the `ensureEditableStatus` check above and this write would be
        // silently overridden: this transaction would still succeed, rewriting items/totals on an order
        // that's no longer editable (e.g. already CONFIRMED, with stock already deducted for the OLD
        // quantities). Guarded the same way every transition function in this file already guards its
        // own status change: atomic `updateMany` re-checking status at write time, conflict if it
        // no longer matches. Confirm/cancel/etc. additionally re-read items fresh inside their own
        // transactions after their claim (see confirmSalesOrder/cancelSalesOrder) so this and those
        // fixes close both directions of the same race.
        const { count } = await tx.salesOrder.updateMany({
            where: { id: orderId, organizationId, status: { in: EDITABLE_ORDER_STATUSES }, ...(0, addItems_1.notAddingItemsWhere)() },
            data: {
                ...(input.branchId ? { branchId: input.branchId } : {}),
                ...(input.customerId !== undefined ? { customerId: input.customerId || null } : {}),
                ...(input.source ? { source: input.source } : {}),
                ...(input.status ? { status: input.status } : {}),
                ...(input.paymentStatus ? { paymentStatus: input.paymentStatus } : {}),
                ...(input.notes !== undefined ? { notes: input.notes || null } : {}),
                ...(prepared
                    ? {
                        subtotal: prepared.totals.subtotal.plus((0, photoItems_1.acceptedPhotoTotal)(existing.photoItems)),
                        taxTotal: prepared.totals.taxTotal,
                        discountTotal: prepared.totals.discountTotal,
                        total: prepared.totals.total.plus((0, photoItems_1.acceptedPhotoTotal)(existing.photoItems)),
                    }
                    : {}),
            },
        });
        if (count === 0) {
            throw ApiError_1.ApiError.conflict("This order has just changed and can't be edited any more");
        }
        if (prepared) {
            await tx.salesOrderItem.deleteMany({
                where: {
                    salesOrderId: orderId,
                },
            });
            await tx.salesOrderItem.createMany({
                data: prepared.items.map((item) => ({
                    salesOrderId: orderId,
                    ...item,
                })),
            });
        }
        await (0, entityFieldTranslations_1.syncEntityFieldTranslations)(tx, {
            organizationId,
            entityType: "SalesOrder",
            entityId: orderId,
            fields: [{ fieldKey: "notes", value: input.notes ?? existing.notes }],
        });
    }, INTERACTIVE_TRANSACTION_OPTIONS);
    const updated = await getSalesOrderById(organizationId, orderId);
    for (const item of updated.items) {
        await (0, entityFieldTranslations_1.syncEntityFieldTranslations)(prisma_1.prisma, {
            organizationId,
            entityType: "SalesOrderItem",
            entityId: item.id,
            fields: [
                { fieldKey: "productNameSnapshot", value: item.productNameSnapshot },
                { fieldKey: "variantNameSnapshot", value: item.variantNameSnapshot },
            ],
        });
    }
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        organizationId,
        actorUserId,
        action: client_1.AuditAction.UPDATE,
        entityType: "SalesOrder",
        entityId: updated.id,
        before: existing,
        after: updated,
    });
    return updated;
}
async function confirmSalesOrder(organizationId, orderId, actorUserId) {
    const order = await getSalesOrderById(organizationId, orderId);
    if (order.status === client_1.SalesOrderStatus.CONFIRMED) {
        throw ApiError_1.ApiError.badRequest("Sales order is already confirmed");
    }
    if (!EDITABLE_ORDER_STATUSES.includes(order.status)) {
        throw ApiError_1.ApiError.badRequest("Only draft or pending orders can be confirmed");
    }
    (0, add_items_service_1.assertCustomerNotAddingItems)(order);
    const proposal = (0, partialFulfilment_1.parsePartialFulfilment)(order.deliveryAddress);
    // A proposal the customer has not answered yet must not be confirmable. Without this, a shop
    // that proposed "3 of the 5" and then hit Confirm would commit — and deduct stock for — the
    // ORIGINAL five it had just said it could not supply.
    if (proposal?.state === "AWAITING_CUSTOMER") {
        throw ApiError_1.ApiError.conflict("This order is waiting for the customer to accept or decline your revised order");
    }
    if ((0, photoItems_1.hasOpenPhotoItems)(order.photoItems)) {
        throw ApiError_1.ApiError.conflict((0, photoItems_1.parsePhotoItems)(order.photoItems)?.state === "AWAITING_SHOP"
            ? "Send prices for the photo items before confirming"
            : "This order is waiting for the customer to accept your prices");
    }
    const confirmed = await (0, inventory_service_1.runStockTransaction)(async (tx) => {
        // Guard against a concurrent confirm racing this same transition (e.g. a double-click or a
        // duplicated webhook retry): claim the row atomically before touching stock. `updateMany`
        // compiles to a single atomic `UPDATE ... WHERE` statement, so the status predicate and the
        // write happen as one indivisible step on any engine (Postgres or, post-migration, SQLite/
        // libSQL) — a second concurrent caller's updateMany re-evaluates the predicate against 0
        // matching rows once this one commits and safely no-ops instead of also decrementing stock for
        // the same order. (Unlike `assignDriverToSalesOrder` below, this doesn't need a cross-row
        // NOT EXISTS check, so the plain compare-and-swap here was never Postgres-specific.)
        const { count } = await tx.salesOrder.updateMany({
            // The customer may tap "Add more items" at this very moment: whoever writes first wins.
            where: { id: orderId, organizationId, status: { in: EDITABLE_ORDER_STATUSES }, ...(0, addItems_1.notAddingItemsWhere)() },
            data: {
                status: client_1.SalesOrderStatus.CONFIRMED,
                confirmedAt: new Date(),
                confirmedById: actorUserId,
            },
        });
        if (count === 0) {
            throw ApiError_1.ApiError.conflict("This order just changed — it may be confirmed already, or the customer is adding items. Open it again.");
        }
        // Bug fix: re-read the order's CURRENT items/branch inside the transaction, right after the
        // atomic claim above, instead of using `order` (read before this transaction even started —
        // and, worse, before this function's own two status checks above it). If a concurrent
        // PATCH /sales-orders/:id changed quantities/branch between that outer read and this claim
        // succeeding, `order.items`/`order.branchId` would be stale — deducting stock for quantities
        // that no longer match what SalesOrderItem actually holds, silently desyncing the immutable
        // ledger from the order (and, on a later cancel, reversing the WRONG — edited — quantity,
        // inflating InventoryBalance.onHand). See updateSalesOrder's own atomic CAS guard for the other
        // half of this race: an edit landing AFTER this claim now correctly fails with a conflict
        // instead of silently overwriting an already-CONFIRMED order's items post-hoc.
        // The customer already approved a reduced order: apply it HERE, inside the same transaction
        // and before the re-read below, so the items and money this confirm commits — and the stock
        // it deducts — are the revised ones. This is the only place a revised order becomes real.
        if (proposal?.state === "CUSTOMER_ACCEPTED") {
            await applyAcceptedPartialFulfilment(tx, orderId, proposal);
        }
        const current = await tx.salesOrder.findUniqueOrThrow({
            where: { id: orderId },
            include: {
                items: { include: { variant: true } },
                branch: true,
                customer: true,
            },
        });
        await deductStockForSalesOrder(tx, { organizationId, order: current, actorUserId });
        await (0, audit_service_1.createAuditLog)(tx, {
            organizationId,
            actorUserId,
            action: proposal?.state === "CUSTOMER_ACCEPTED" ? client_1.AuditAction.ORDER_PARTIAL_ACCEPT : client_1.AuditAction.ORDER_CONFIRM,
            entityType: "SalesOrder",
            entityId: order.id,
            before: order,
            after: current,
        });
        return current;
    }, INTERACTIVE_TRANSACTION_OPTIONS);
    if (confirmed.externalOrderId) {
        void (0, order_event_webhook_service_1.notifyOrderEvent)({
            externalOrderId: confirmed.externalOrderId,
            status: confirmed.status,
            eventType: "CONFIRMED",
            // Carries the now-ACCEPTED proposal so NearCart can settle its own copy of the order to the
            // revised lines in the same beat it learns the order was confirmed.
            partialFulfilment: (0, partialFulfilment_1.parsePartialFulfilment)(confirmed.deliveryAddress),
        });
    }
    return confirmed;
}
/**
 * `actorUserId` is nullable for the same reason as `cancelSalesOrder` above: the
 * order-confirmation-sweep cron (jobs/order-confirmation-sweep.ts) auto-rejects PENDING orders
 * past their `confirmationDeadlineAt` with no authenticated staff user behind the action. Passing
 * `null` round-trips cleanly through `createAuditLog`'s already-nullable `actorUserId` — real
 * staff-initiated rejects (the controller) continue to pass a real string.
 */
async function rejectSalesOrder(organizationId, orderId, actorUserId, rejectionReason, options = {}) {
    const order = await getSalesOrderById(organizationId, orderId);
    if (DELIVERED_OR_RETURNED_STATUSES.includes(order.status)) {
        throw ApiError_1.ApiError.badRequest("Delivered or returned orders cannot be rejected");
    }
    if (!EDITABLE_ORDER_STATUSES.includes(order.status)) {
        throw ApiError_1.ApiError.badRequest("Only draft or pending orders can be rejected");
    }
    // Bug fixed: this used to be a plain `prisma.salesOrder.update` after the status checks above,
    // with no re-check of status at write time — a classic TOCTOU race against `confirmSalesOrder`
    // (which DOES atomically compare-and-swap). Two concurrent requests — a staff member clicking
    // Confirm while another clicks Reject, or the order-confirmation-sweep cron auto-rejecting the
    // same order a staff member is confirming — could both pass their own status check against the
    // same stale read, then confirm decrements stock and this unconditional update would overwrite
    // status back to REJECTED afterward, leaving a REJECTED order with stock already deducted and no
    // reversal (REJECTED is defined as "nothing was ever deducted, no reversal needed"). Guarded the
    // same way `confirmSalesOrder`/`markSalesOrderReady` already are: an atomic `updateMany` that
    // only succeeds if the row is still in an editable status at the moment of the write itself.
    const { count } = await prisma_1.prisma.salesOrder.updateMany({
        where: { id: orderId, organizationId, status: { in: EDITABLE_ORDER_STATUSES } },
        data: {
            status: client_1.SalesOrderStatus.REJECTED,
            rejectionReason,
        },
    });
    if (count === 0) {
        throw ApiError_1.ApiError.conflict("This order has just changed. It may already be confirmed or rejected");
    }
    // A rejected order's open partial-fulfilment question is moot — clear it so NearCart stops
    // showing the customer "waiting for your approval" (audit 2026-12-09).
    await (0, partialFulfilment_1.clearOpenPartialFulfilment)(prisma_1.prisma, orderId);
    const updated = await prisma_1.prisma.salesOrder.findUniqueOrThrow({ where: { id: orderId } });
    await (0, entityFieldTranslations_1.syncEntityFieldTranslations)(prisma_1.prisma, {
        organizationId,
        entityType: "SalesOrder",
        entityId: updated.id,
        fields: [{ fieldKey: "rejectionReason", value: rejectionReason }],
    });
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        organizationId,
        actorUserId,
        action: client_1.AuditAction.ORDER_REJECT,
        entityType: "SalesOrder",
        entityId: updated.id,
        before: order,
        after: updated,
    });
    if (updated.externalOrderId) {
        void (0, order_event_webhook_service_1.notifyOrderEvent)({
            externalOrderId: updated.externalOrderId,
            status: updated.status,
            // The confirmation-deadline sweep is not the shop saying no — NearCart words AUTO_CANCELLED
            // as "the shop did not confirm in time" instead of "the shop was unable to accept". The
            // status stays REJECTED, which NearCart maps the same way for both events.
            eventType: options.photoPricesExpired ? "PHOTO_PRICES_EXPIRED" : options.autoCancelled ? "AUTO_CANCELLED" : "REJECTED",
            // Shown to the customer on their order (2026-12-10 — it never left this backend before).
            rejectionReason: options.autoCancelled ? null : updated.rejectionReason,
        });
    }
    return updated;
}
/**
 * `actorUserId` is nullable: this is the one sales-order transition that can also be triggered
 * by the marketplace bridge (see marketplace.service.ts cancelBridgedSalesOrder) rather than an
 * authenticated staff user, and there is no sentinel "system" User row in this schema to fall
 * back to — fabricating one would require a schema change of its own and would misrepresent the
 * action as having been taken by a real account. Passing `null` here is the deliberate choice:
 * `AuditLog.actorUserId` and `InventoryLedger.createdById` are both already nullable FKs, so a
 * null actor round-trips cleanly, and the audit action (ORDER_CANCEL vs ORDER_CANCEL_BRIDGE,
 * chosen below) plus the `meta` note is what actually distinguishes "cancelled via the customer
 * app" for reporting — not a fake user id.
 */
async function cancelSalesOrder(organizationId, orderId, actorUserId, 
// `waitingSince`: the customer gave up waiting — only an order packed by that time and still
// without a driver, or confirmed by then and still not packed, may be claimed, decided by the
// same atomic write.
options = {}) {
    const order = await getSalesOrderById(organizationId, orderId);
    if (CLOSED_ORDER_STATUSES.includes(order.status)) {
        throw ApiError_1.ApiError.badRequest("Order is already closed");
    }
    if (DELIVERED_OR_RETURNED_STATUSES.includes(order.status)) {
        throw ApiError_1.ApiError.badRequest("Delivered or returned orders cannot be cancelled in this flow");
    }
    let refunds = [];
    const cancelled = await (0, inventory_service_1.runStockTransaction)(async (tx) => {
        // Bug fixed: this previously decided whether to reverse stock, and then whether to write
        // CANCELLED at all, purely from the `order` snapshot read by `getSalesOrderById` BEFORE this
        // transaction started — with no re-check of status at write time. That's a TOCTOU race against
        // every other transition (confirm/reject/mark-ready/deliver), all of which DO atomically
        // compare-and-swap their own status change. Concretely: if this order was CONFIRMED (stock
        // already deducted) at read time but gets DELIVERED by someone else before this transaction's
        // final `update` runs, the stale `order.status` still says CONFIRMED, so this code reverses
        // stock for an order that was actually delivered (double-dipping the ledger) and then
        // unconditionally overwrites DELIVERED back to CANCELLED — corrupting both the order status
        // and the stock count for an item that was physically handed to the customer.
        //
        // Fixed by claiming the row atomically FIRST via `updateMany`, split into the two disjoint
        // status sets that determine whether a reversal is owed (mirrors the same "atomic UPDATE...
        // WHERE decides the transition" pattern already used by confirmSalesOrder/markSalesOrderReady/
        // assignDriverToSalesOrder). Only the branch whose `updateMany` actually matched a row tells us
        // which prior state we truly claimed — not the pre-transaction snapshot.
        const deductedClaim = await tx.salesOrder.updateMany({
            where: options.waitingSince
                ? {
                    id: orderId,
                    organizationId,
                    OR: [
                        { status: client_1.SalesOrderStatus.READY, assignedDriverId: null, readyAt: { lte: options.waitingSince } },
                        {
                            status: client_1.SalesOrderStatus.CONFIRMED,
                            confirmedAt: { lte: options.waitingSince },
                            AND: [{ OR: [{ deliverFrom: null }, { deliverFrom: { lte: new Date() } }] }],
                        },
                    ],
                }
                : { id: orderId, organizationId, status: { in: options.beforePickupOnly
                            ? CANCELLABLE_STOCK_REVERSAL_STATUSES.filter((status) => status !== client_1.SalesOrderStatus.OUT_FOR_DELIVERY)
                            : CANCELLABLE_STOCK_REVERSAL_STATUSES } },
            data: { status: client_1.SalesOrderStatus.CANCELLED },
        });
        const stockWasDeducted = deductedClaim.count > 0;
        if (!stockWasDeducted && options.waitingSince) {
            throw ApiError_1.ApiError.conflict("Order can no longer be cancelled — it has just moved on");
        }
        if (!stockWasDeducted) {
            const undeductedClaim = await tx.salesOrder.updateMany({
                where: { id: orderId, organizationId, status: { in: EDITABLE_ORDER_STATUSES } },
                data: { status: client_1.SalesOrderStatus.CANCELLED },
            });
            if (undeductedClaim.count === 0) {
                throw ApiError_1.ApiError.conflict("This order can't be cancelled any more. It has just changed");
            }
        }
        // Same as reject: a cancelled order's open partial-fulfilment question is moot.
        await (0, partialFulfilment_1.clearOpenPartialFulfilment)(tx, orderId);
        // Bug fix: re-read current items (with variant costPrice) inside the tx, AFTER whichever claim
        // above succeeded, instead of the pre-transaction `order.items` snapshot — see
        // confirmSalesOrder's fuller rationale for this same pattern. Matters here specifically because
        // the quantity being reversed must match what was actually deducted at confirm time, which
        // reflects the CURRENT SalesOrderItem rows, not whatever this function's own outer read
        // happened to see before a concurrent edit (now itself guarded — see updateSalesOrder) landed.
        const updated = await tx.salesOrder.findUniqueOrThrow({
            where: { id: orderId },
            include: { items: { include: { variant: true } } },
        });
        if (stockWasDeducted) {
            await returnOrderStock(tx, { organizationId, order: updated, actorUserId, note: "Sales order cancelled" });
        }
        refunds = await (0, goods_payments_ledger_1.openGoodsRefunds)(tx, updated.assignedDriverId, [updated], client_1.GoodsRefundReason.CANCELLED);
        await (0, audit_service_1.createAuditLog)(tx, {
            organizationId,
            actorUserId,
            // Was plain AuditAction.UPDATE regardless of caller before this change — every other
            // transition (CONFIRM/REJECT/DELIVER/READY) already had a dedicated action, cancel was the
            // one exception. Fixed alongside adding the bridge distinction since both changes touch
            // this exact line.
            action: actorUserId ? client_1.AuditAction.ORDER_CANCEL : client_1.AuditAction.ORDER_CANCEL_BRIDGE,
            entityType: "SalesOrder",
            entityId: order.id,
            before: order,
            after: updated,
            meta: actorUserId ? undefined : { source: "marketplace_bridge", note: "Cancelled via NearCart customer app" },
        });
        return updated;
    }, INTERACTIVE_TRANSACTION_OPTIONS);
    void (0, goods_payments_ledger_1.tellAboutRefunds)(refunds);
    // Audit fix 2026-09-26: a shop cancelling an order that already had a driver used to tell the
    // driver nothing — the order just vanished from their list (or not, if they were mid-ride with
    // it). Tell them, drop the stop from their trip, and let the freed capacity be used.
    if (order.assignedDriverId) {
        void (0, push_notification_service_1.sendPushToDriver)(order.assignedDriverId, {
            title: "Order cancelled",
            body: order.status === client_1.SalesOrderStatus.OUT_FOR_DELIVERY
                ? `Order #${order.orderNumber} was cancelled by the ${actorUserId ? "shop" : "customer"}. Please return it to the shop.`
                : `Order #${order.orderNumber} was cancelled by the ${actorUserId ? "shop" : "customer"}. Skip that pickup.`,
            data: { salesOrderId: order.id },
            channelId: "order_alert",
        }).catch((error) => {
            console.warn(`[sales-orders] Failed to tell driver about cancelled order ${order.id}`, error);
        });
        void (0, dispatch_service_1.refreshTrip)(order.deliveryTripId).then(() => (0, dispatch_service_1.runDispatch)("order-cancelled"));
    }
    // Only staff-initiated cancels need to be echoed back — a bridge-initiated cancel (actorUserId
    // null, "Cancelled via NearCart customer app") originated from NearCart itself, which already
    // knows its own order was cancelled and doesn't need to be told about it again.
    if (actorUserId && cancelled.externalOrderId) {
        void (0, order_event_webhook_service_1.notifyOrderEvent)({
            externalOrderId: cancelled.externalOrderId,
            status: cancelled.status,
            eventType: "CANCELLED",
        });
    }
    return cancelled;
}
async function deliverSalesOrder(organizationId, orderId, actorUserId) {
    const order = await getSalesOrderById(organizationId, orderId);
    if (order.status === client_1.SalesOrderStatus.DELIVERED) {
        throw ApiError_1.ApiError.badRequest("Sales order is already delivered");
    }
    if (!DELIVERABLE_ORDER_STATUSES.includes(order.status)) {
        throw ApiError_1.ApiError.badRequest("Only confirmed orders can be delivered");
    }
    // Bug fixed: same TOCTOU class as reject/cancel above — this used to be an unconditional
    // `prisma.salesOrder.update` after the status checks, so e.g. a concurrent cancel racing this
    // deliver (both reading the same pre-transition status) could overwrite each other's terminal
    // state depending on write order, or two concurrent deliver calls could both "succeed" past the
    // already-delivered guard. Guarded with the same atomic-`updateMany`-then-conflict pattern used
    // throughout this file.
    let refunds = [];
    const updated = await prisma_1.prisma.$transaction(async (tx) => {
        const { count } = await tx.salesOrder.updateMany({
            where: { id: orderId, organizationId, status: { in: DELIVERABLE_ORDER_STATUSES } },
            data: {
                status: client_1.SalesOrderStatus.DELIVERED,
                deliveredAt: new Date(),
                deliveredById: actorUserId,
                // Cash on delivery / pay at shop is settled at the handover — see isSettledOnDelivery.
                ...((0, orderPayment_1.isSettledOnDelivery)(order) ? { paymentStatus: client_1.PaymentStatus.PAID } : {}),
            },
        });
        if (count === 0) {
            throw ApiError_1.ApiError.conflict("This order has just changed. It may already be delivered or cancelled");
        }
        const delivered = await tx.salesOrder.findUniqueOrThrow({ where: { id: orderId } });
        if (!delivered.goodsPaymentMode)
            return delivered;
        if (!delivered.pickedUpAt) {
            // The shop handed it over itself, so the driver neither had the goods nor took any money.
            refunds = await (0, goods_payments_ledger_1.openGoodsRefunds)(tx, delivered.assignedDriverId, [delivered], client_1.GoodsRefundReason.SHOP_DELIVERED);
            return delivered;
        }
        await (0, goods_payments_ledger_1.recordOwedAfterDelivery)(tx, delivered);
        return tx.salesOrder.update({ where: { id: orderId }, data: { driverCollectedAmount: (0, decimal_1.toDecimal)((0, orderPayment_1.computeAmountToCollect)(order)) } });
    }, INTERACTIVE_TRANSACTION_OPTIONS);
    void (0, goods_payments_ledger_1.tellAboutRefunds)(refunds);
    // The shop handed it over itself while a driver was still on it (customer collected at the
    // counter, or the driver's app died). Without this the driver's trip stayed ACTIVE with nothing
    // left on it and the driver was never told.
    if (order.assignedDriverId) {
        void (0, push_notification_service_1.sendPushToDriver)(order.assignedDriverId, {
            title: "Order completed by the shop",
            body: `The shop marked order #${order.orderNumber} as delivered — it's off your list.`,
            data: { salesOrderId: order.id },
        }).catch((error) => {
            console.warn(`[sales-orders] Failed to tell driver about shop-delivered order ${order.id}`, error);
        });
        void (0, dispatch_service_1.refreshTrip)(order.deliveryTripId)
            .then(() => (0, dispatch_service_1.runDispatch)("order-delivered-by-shop"))
            .catch((error) => console.warn(`[sales-orders] Trip refresh after shop deliver failed for ${order.id}`, error));
    }
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        organizationId,
        actorUserId,
        action: client_1.AuditAction.ORDER_DELIVER,
        entityType: "SalesOrder",
        entityId: updated.id,
        before: order,
        after: updated,
    });
    if (updated.externalOrderId) {
        void (0, order_event_webhook_service_1.notifyOrderEvent)({
            externalOrderId: updated.externalOrderId,
            status: updated.status,
            eventType: "DELIVERED",
            // Staff-initiated deliver (as opposed to the driver-app flow in
            // driver-orders.service.ts's deliverDriverOrder) never captures a new photo itself, but
            // carries whatever's already on the row for consistency with that other DELIVERED sender —
            // see NotifyOrderEventInput's doc comment.
            deliveryProofPhotoUrl: updated.deliveryProofPhotoUrl,
            deliveryProofPhotoUrls: updated.deliveryProofPhotoUrls ?? undefined,
        });
    }
    return updated;
}
/** Orders the driver completed the trip for, and is paid for: handed over, or brought back
 *  because the customer couldn't take them (owner's decision 2026-12-19). */
exports.FINISHED_BY_DRIVER_STATUSES = [client_1.SalesOrderStatus.DELIVERED, client_1.SalesOrderStatus.RETURNED];
exports.ACTIVE_DRIVER_ORDER_STATUSES = [
    client_1.SalesOrderStatus.READY,
    client_1.SalesOrderStatus.OUT_FOR_DELIVERY,
];
const EARTH_RADIUS_KM = 6371;
function toRadians(degrees) {
    return (degrees * Math.PI) / 180;
}
/** Standard haversine great-circle distance between two lat/long points, in kilometers. */
function haversineDistanceKm(from, to) {
    const dLat = toRadians(to.latitude - from.latitude);
    const dLon = toRadians(to.longitude - from.longitude);
    const lat1 = toRadians(from.latitude);
    const lat2 = toRadians(to.latitude);
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.sin(dLon / 2) * Math.sin(dLon / 2) * Math.cos(lat1) * Math.cos(lat2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return EARTH_RADIUS_KM * c;
}
/**
 * Clamps a linear base+per-km driver fare between DRIVER_FARE_MIN/MAX (see config/env.ts's doc
 * comment on those four DRIVER_FARE_* vars). Called once from `markSalesOrderReady` at mark-ready
 * time using the branch↔delivery-address distance — NOT the same distance
 * `findNearestFreeDriver` computes (branch↔candidate-driver, for matching purposes only). Rounded
 * to 2 decimal places since this feeds a `Decimal` money column (`SalesOrder.driverDeliveryFee`).
 */
function computeDriverFare(distanceKm) {
    const raw = env_1.env.DRIVER_FARE_BASE + env_1.env.DRIVER_FARE_PER_KM * distanceKm;
    const clamped = Math.min(Math.max(raw, env_1.env.DRIVER_FARE_MIN), env_1.env.DRIVER_FARE_MAX);
    return Math.round(clamped * 100) / 100;
}
/**
 * Parses `SalesOrder.deliveryAddress` (a `Json?` column shaped `{ addressLine, latitude,
 * longitude }`, see the doc comment on that column in schema.prisma) back into just the
 * coordinates needed for fare calculation. Tolerant of null/malformed values (pre-migration rows
 * with no deliveryAddress at all, or a row where latitude/longitude were never supplied) — returns
 * null rather than throwing, mirroring `parseDeclinedDriverIds` below: a fare-calculation read
 * should never be able to break the mark-ready transition itself.
 *
 * Bug found live 2026-08-15: this always returned null in production, confirmed by direct repro
 * (fresh order, valid deliveryAddress and branch coordinates both present, fare fields still
 * came back null). Root cause: `typeof deliveryAddress !== "object"` was tripping because the
 * value read back through this codebase's Prisma+libSQL/Turso adapter setup was a raw JSON
 * *string*, not an already-parsed object, in at least some cases — the exact conditions weren't
 * fully pinned down, so this now handles the string case defensively via JSON.parse rather than
 * assuming Prisma always deserializes `Json?` columns before this function sees them.
 */
function parseDeliveryAddressCoords(deliveryAddress) {
    let value = deliveryAddress;
    if (typeof value === "string") {
        try {
            value = JSON.parse(value);
        }
        catch {
            return null;
        }
    }
    if (typeof value !== "object" || value === null) {
        return null;
    }
    const { latitude, longitude } = value;
    if (typeof latitude !== "number" || typeof longitude !== "number") {
        return null;
    }
    return { latitude, longitude };
}
/**
 * Parses `SalesOrder.declinedByDriverIds` (a `Json?` column storing a plain string array of
 * `Driver.id`s who have ever declined that specific order) back into a string array. Tolerant of
 * null/malformed values (pre-migration rows, or any future manual DB edit) — falls back to an
 * empty array rather than throwing, since a decline-history read should never be able to break
 * order-matching.
 *
 * Bug found live 2026-08-15 (same root cause as parseDeliveryAddressCoords above): this silently
 * returned `[]` in production even for orders with a real, previously-written decline history,
 * because the value read back through this codebase's Prisma+libSQL/Turso setup was a raw JSON
 * *string* in at least some cases, and `Array.isArray("...")` is always false on a string. That
 * broke the "never re-offer to a driver who already declined" guarantee — a declined order could
 * bounce right back to the same driver. Now handles the string case via JSON.parse first.
 */
function parseDeclinedDriverIds(value) {
    let parsed = value;
    if (typeof parsed === "string") {
        try {
            parsed = JSON.parse(parsed);
        }
        catch {
            return [];
        }
    }
    if (!Array.isArray(parsed)) {
        return [];
    }
    return parsed.filter((entry) => typeof entry === "string");
}
/**
 * Ranks currently-free, VERIFIED drivers by distance from a branch's pickup-point coordinates and
 * returns the closest one within `DRIVER_MATCH_RADIUS_KM`, or `null` if the branch has no
 * coordinates set, no driver is free, or no free driver is within radius. "Free" = a driver has
 * `isAvailableForAssignment: true` and no `SalesOrder` currently assigned to them with status
 * READY/OUT_FOR_DELIVERY (see the `Driver.assignedOrders` relation). Called automatically from
 * `markSalesOrderReady` below — the existing manual assign-driver dropdown in the Inventory
 * frontend remains available as a fallback when this returns null.
 *
 * `excludeDriverIds` — bug fixed 2026-08-07: this used to be a single `excludeDriverId?: string`,
 * only ever excluding whichever driver had JUST declined THIS SPECIFIC call. That let two drivers
 * ping-pong an order back and forth: driver A declines (excluded, reassigned to B) -> driver B
 * also declines (only B is excluded this time, A is free again) -> A gets re-matched to the exact
 * order they already turned down, with no memory of it. Callers should now pass the FULL
 * accumulated decline history for the order (see `parseDeclinedDriverIds` +
 * `SalesOrder.declinedByDriverIds`), not just the latest decliner.
 */
async function findNearestFreeDriver(branchId, excludeDriverIds = []) {
    const branch = await prisma_1.prisma.branch.findUnique({
        where: { id: branchId },
        select: { latitude: true, longitude: true },
    });
    if (!branch || branch.latitude == null || branch.longitude == null) {
        return null;
    }
    const branchOrigin = { latitude: branch.latitude, longitude: branch.longitude };
    const candidates = await prisma_1.prisma.driver.findMany({
        where: {
            isAvailableForAssignment: true,
            status: client_1.DriverStatus.VERIFIED,
            lastKnownLatitude: { not: null },
            lastKnownLongitude: { not: null },
            // Bug found live 2026-08-09: a driver whose location ping went silent (app killed, dead
            // phone, no network) while still toggled "available" used to keep matching here forever on
            // whatever coordinates it last reported, however old. The app pings ~once/minute while
            // online (see updateDriverLocation), so anything older than DRIVER_LOCATION_STALE_MINUTES
            // means the driver has effectively gone dark — treat them the same as "no location" rather
            // than trusting a stale fix.
            lastLocationAt: { gte: new Date(Date.now() - env_1.env.DRIVER_LOCATION_STALE_MINUTES * 60_000) },
            // Excludes every driver who has ever declined this exact order (see
            // driver-orders.service.ts declineDriverOrder + SalesOrder.declinedByDriverIds) — not just
            // the single most recent decliner, so a small pool of drivers can't get bounced the same
            // order back and forth indefinitely.
            ...(excludeDriverIds.length > 0 ? { id: { notIn: excludeDriverIds } } : {}),
            // Shop-owned drivers (2026-09-24) only ever carry their own branch's orders; for that branch
            // they compete with general drivers on distance like anyone else.
            OR: [{ shopBranchId: null }, { shopBranchId: branchId }],
            assignedOrders: {
                none: {
                    status: { in: exports.ACTIVE_DRIVER_ORDER_STATUSES },
                },
            },
        },
        select: { id: true, lastKnownLatitude: true, lastKnownLongitude: true },
    });
    let nearest = null;
    for (const candidate of candidates) {
        if (candidate.lastKnownLatitude == null || candidate.lastKnownLongitude == null) {
            continue;
        }
        const distanceKm = haversineDistanceKm(branchOrigin, {
            latitude: candidate.lastKnownLatitude,
            longitude: candidate.lastKnownLongitude,
        });
        if (distanceKm > env_1.env.DRIVER_MATCH_RADIUS_KM) {
            continue;
        }
        if (!nearest || distanceKm < nearest.distanceKm) {
            nearest = { id: candidate.id, distanceKm };
        }
    }
    return nearest ? { id: nearest.id } : null;
}
/**
 * Fix (2026-08-07, E2E_SCENARIOS_FAILURE_EDGECASES.md C4): the inverse of `findNearestFreeDriver`
 * above — instead of "given a READY order, find the nearest free driver", this is "given a driver
 * who just came online, find the nearest READY-and-unassigned order they could take". Called from
 * `updateDriverAvailability` below right after a driver flips online, since previously nothing
 * ever re-ran matching when a driver became available again — an order that went READY while 0
 * drivers were online would sit unassigned forever unless a manager manually intervened.
 *
 * Deliberately narrow in scope per the fix's own instructions: matches AT MOST ONE order (the
 * nearest eligible one) to this one driver — not a full re-balancing sweep across every
 * READY-unassigned order and every online driver, which is a materially bigger feature. Reuses the
 * same radius/distance/eligibility rules as the forward path: branch must have coordinates, order
 * must be within `DRIVER_MATCH_RADIUS_KM` of the driver's last known location, and this driver
 * must not be in that specific order's `declinedByDriverIds` history (mirrors
 * `findNearestFreeDriver`'s exclusion — a driver coming back online shouldn't be immediately
 * handed an order they already turned down).
 */
async function findNearestUnassignedOrderForDriver(driverId, driverLocation) {
    const driver = await prisma_1.prisma.driver.findUnique({ where: { id: driverId }, select: { shopBranchId: true } });
    const freshSince = new Date(Date.now() - exports.STALE_READY_ORDER_MAX_AGE_MS);
    const candidates = await prisma_1.prisma.salesOrder.findMany({
        where: {
            status: client_1.SalesOrderStatus.READY,
            assignedDriverId: null,
            // OWN_DRIVER orders wait for the shop to pick; nothing is auto-assigned to them.
            OR: [{ driverDispatchMode: null }, { driverDispatchMode: client_1.DriverDispatchMode.NEARCART }],
            // A shop-owned driver only ever gets their own branch's orders.
            ...(driver?.shopBranchId ? { branchId: driver.shopBranchId } : {}),
            // Hyperlocal orders are same-day. Without an age cap, a READY order nobody ever collected
            // was pushed to whichever driver next came online — on-device 2026-09-20 a driver going
            // online was handed a 5-week-old order. Older ones need a human (shop cancels/reassigns).
            // Counted from packing, not checkout — see isWithinAutoDispatchWindow.
            AND: [{ OR: [{ readyAt: { gte: freshSince, lte: new Date() } }, { readyAt: null, createdAt: { gte: freshSince } }] }],
            branch: {
                latitude: { not: null },
                longitude: { not: null },
            },
        },
        select: {
            id: true,
            declinedByDriverIds: true,
            branch: { select: { latitude: true, longitude: true } },
        },
    });
    let nearest = null;
    for (const candidate of candidates) {
        if (candidate.branch.latitude == null || candidate.branch.longitude == null) {
            continue;
        }
        if (parseDeclinedDriverIds(candidate.declinedByDriverIds).includes(driverId)) {
            continue;
        }
        const distanceKm = haversineDistanceKm(driverLocation, {
            latitude: candidate.branch.latitude,
            longitude: candidate.branch.longitude,
        });
        if (distanceKm > env_1.env.DRIVER_MATCH_RADIUS_KM) {
            continue;
        }
        if (!nearest || distanceKm < nearest.distanceKm) {
            nearest = { id: candidate.id, distanceKm };
        }
    }
    return nearest ? { id: nearest.id } : null;
}
/**
 * Re-derives WHY `findNearestFreeDriver` came back empty, for the human-facing notification below
 * — `findNearestFreeDriver` itself just returns `null` either way, which is fine for the
 * auto-assign control flow but not descriptive enough for a staff-facing alert. Cheap (single
 * indexed row lookup), only ever called on the rare failure path, so re-checking branch
 * coordinates here rather than threading a reason code through `findNearestFreeDriver`'s return
 * type (which every other caller would then have to unpack) is the simpler tradeoff.
 */
async function determineAutoAssignFailureReason(branchId) {
    const branch = await prisma_1.prisma.branch.findUnique({
        where: { id: branchId },
        select: { latitude: true, longitude: true },
    });
    if (!branch || branch.latitude == null || branch.longitude == null) {
        return "NO_BRANCH_COORDINATES";
    }
    return "NO_DRIVER_AVAILABLE";
}
async function describeAutoAssignFailure(branchId) {
    const branch = await prisma_1.prisma.branch.findUnique({
        where: { id: branchId },
        select: { latitude: true, longitude: true },
    });
    if (!branch || branch.latitude == null || branch.longitude == null) {
        return { code: "NO_BRANCH_COORDINATES" };
    }
    const online = await prisma_1.prisma.driver.findMany({
        where: {
            isAvailableForAssignment: true,
            status: client_1.DriverStatus.VERIFIED,
            OR: [{ shopBranchId: null }, { shopBranchId: branchId }],
        },
        select: {
            lastKnownLatitude: true,
            lastKnownLongitude: true,
            lastLocationAt: true,
            _count: { select: { assignedOrders: { where: { status: { in: exports.ACTIVE_DRIVER_ORDER_STATUSES } } } } },
        },
    });
    if (online.length === 0)
        return { code: "NO_DRIVER_ONLINE" };
    const staleBefore = Date.now() - env_1.env.DRIVER_LOCATION_STALE_MINUTES * 60_000;
    const located = online.filter((d) => d.lastKnownLatitude != null &&
        d.lastKnownLongitude != null &&
        d.lastLocationAt != null &&
        d.lastLocationAt.getTime() >= staleBefore);
    if (located.length === 0)
        return { code: "NO_RECENT_LOCATION", onlineCount: online.length };
    const free = located.filter((d) => d._count.assignedOrders === 0);
    if (free.length === 0)
        return { code: "ALL_BUSY", onlineCount: located.length };
    const origin = { latitude: branch.latitude, longitude: branch.longitude };
    const nearestKm = Math.min(...free.map((d) => haversineDistanceKm(origin, { latitude: d.lastKnownLatitude, longitude: d.lastKnownLongitude })));
    if (nearestKm > env_1.env.DRIVER_MATCH_RADIUS_KM) {
        return {
            code: "OUT_OF_RANGE",
            nearestKm: Math.round(nearestKm * 10) / 10,
            radiusKm: env_1.env.DRIVER_MATCH_RADIUS_KM,
        };
    }
    // A free driver is in range but wasn't picked: they declined this order, or dispatch lost a race.
    return { code: "NOT_MATCHED" };
}
function autoAssignFailureSentence(detail) {
    switch (detail.code) {
        case "NO_BRANCH_COORDINATES":
            return "your shop has no map location set, so drivers can't be matched";
        case "NO_DRIVER_ONLINE":
            return "no delivery partner is online right now";
        case "NO_RECENT_LOCATION":
            return "drivers are online but their phones haven't shared a location recently";
        case "ALL_BUSY":
            return "every nearby driver is busy on another delivery";
        case "OUT_OF_RANGE":
            return `the nearest free driver is ${detail.nearestKm} km away (limit ${detail.radiusKm} km)`;
        case "NOT_MATCHED":
            return "no free driver has taken it yet";
    }
}
/**
 * Fix (2026-08-07, E2E_SCENARIOS_CONTEXTUAL.md B6 / FAILURE_EDGECASES.md C4): previously, when
 * auto-assignment found no match, a READY order was left completely invisible — no audit log
 * entry beyond the unremarkable ORDER_READY transition, no notification, nothing. A human could
 * only discover the gap by opening that exact order's detail page. This writes an
 * ORDER_AUTOASSIGN_FAILED audit entry AND a NEW_ORDER-style NotificationLog + push to org staff,
 * reusing the exact same record+push pattern `createBridgedSalesOrder` already uses for new-order
 * alerts (see marketplace.service.ts) rather than inventing a second alerting mechanism.
 * Best-effort/never-throws: called from a context where auto-assignment has already failed, so a
 * failure here must not turn that into a harder error.
 *
 * Exported (2026-08-08 bug-hunt sweep): originally only called from `markSalesOrderReady` below,
 * but `declineDriverOrder`'s own failed-rematch path (driver-orders.service.ts) left the exact
 * same READY-and-unassigned state with zero trace — arguably the MORE common way an order ends up
 * stuck, since it requires an active decline rather than just an empty driver pool at ready-time.
 * Exporting so both call sites share one alerting path instead of drifting into two.
 */
async function notifyStaffOfAutoAssignFailure(organizationId, order) {
    try {
        const reason = await determineAutoAssignFailureReason(order.branchId);
        const detail = await describeAutoAssignFailure(order.branchId);
        // Dispatch keeps retrying on its own tick only inside the automatic-dispatch window (see
        // STALE_READY_ORDER_MAX_AGE_MS); past it, "we'll keep looking" was a promise nobody kept.
        const autoRetry = isWithinAutoDispatchWindow(order);
        await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
            organizationId,
            action: client_1.AuditAction.ORDER_AUTOASSIGN_FAILED,
            entityType: "SalesOrder",
            entityId: order.id,
            meta: { reason, detail, autoRetry },
        });
        const title = "Driver auto-assignment failed";
        // Dispatch keeps retrying on its own tick, so "assign manually" was misleading on its own.
        const body = detail.code === "NO_BRANCH_COORDINATES"
            ? `Order #${order.orderNumber} is ready but ${autoAssignFailureSentence(detail)}. Set it in Branches, or use your own driver.`
            : autoRetry
                ? `Order #${order.orderNumber} is ready but ${autoAssignFailureSentence(detail)}. We'll keep looking — or send your own driver.`
                : `Order #${order.orderNumber} is ready but ${autoAssignFailureSentence(detail)}. It has been waiting over a day, so we've stopped looking on our own — tap Find a driver to try again, or send your own driver.`;
        const data = { salesOrderId: order.id, reason, detailCode: detail.code };
        void (0, push_notification_service_1.sendPushToOrgStaff)(organizationId, { title, body, data, channelId: "order_alert" }, { branchId: order.branchId }).catch((error) => {
            console.warn(`[sales-orders] Failed to push auto-assign-failure alert to org staff for order ${order.id}`, error);
        });
        await (0, notifications_service_1.recordNotificationLog)(prisma_1.prisma, {
            organizationId,
            branchId: order.branchId,
            type: client_1.NotificationLogType.ORDER_AUTOASSIGN_FAILED,
            title,
            body,
            data,
        });
    }
    catch (error) {
        console.warn(`[sales-orders] Failed to record auto-assign-failure notification for order ${order.id}`, error);
    }
}
/**
 * OWN_DRIVER orders are never auto-reassigned: when the picked driver can't take it, declines, or
 * times out, the order goes back to the shop to choose again (owner's rule, 2026-09-24). Same
 * audit + push + NotificationLog trail as notifyStaffOfAutoAssignFailure, so the partner app's
 * existing alert (which opens the order) just works. Best-effort, never throws.
 */
async function notifyStaffOwnDriverNeeded(organizationId, order, reason, driverName) {
    try {
        await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
            organizationId,
            action: client_1.AuditAction.ORDER_AUTOASSIGN_FAILED,
            entityType: "SalesOrder",
            entityId: order.id,
            meta: { reason: `OWN_DRIVER_${reason}` },
        });
        const who = driverName ?? "Your driver";
        const title = "Pick a driver";
        const body = reason === "DECLINED"
            ? `${who} declined order #${order.orderNumber}. Pick another of your drivers or let NearCart choose.`
            : reason === "TIMED_OUT"
                ? `${who} didn't respond to order #${order.orderNumber}. Pick another of your drivers or let NearCart choose.`
                : reason === "TIME_TO_GO"
                    ? `It's time for order #${order.orderNumber} to leave. Pick one of your drivers or let NearCart choose.`
                    : `Order #${order.orderNumber} is packed but your driver couldn't take it. Pick another driver or let NearCart choose.`;
        const data = { salesOrderId: order.id, reason: `OWN_DRIVER_${reason}` };
        void (0, push_notification_service_1.sendPushToOrgStaff)(organizationId, { title, body, data, channelId: "order_alert" }, { branchId: order.branchId }).catch((error) => {
            console.warn(`[sales-orders] Failed to push own-driver alert for order ${order.id}`, error);
        });
        await (0, notifications_service_1.recordNotificationLog)(prisma_1.prisma, {
            organizationId,
            branchId: order.branchId,
            type: client_1.NotificationLogType.ORDER_AUTOASSIGN_FAILED,
            title,
            body,
            data,
        });
    }
    catch (error) {
        console.warn(`[sales-orders] Failed to record own-driver notification for order ${order.id}`, error);
    }
}
/**
 * The shop's pick for an OWN_DRIVER order must be one of that branch's own drivers, approved, and
 * online and free right now — the same things the picker greys out, re-checked here because the
 * list can be seconds stale. Checked BEFORE any state change so a bad pick leaves the order as-is.
 */
async function assertOwnDriverAvailable(branchId, driverId) {
    const driver = await prisma_1.prisma.driver.findUnique({
        where: { id: driverId },
        select: {
            fullName: true,
            status: true,
            shopBranchId: true,
            isAvailableForAssignment: true,
            lastLocationAt: true,
            _count: { select: { assignedOrders: { where: { status: { in: exports.ACTIVE_DRIVER_ORDER_STATUSES } } } } },
        },
    });
    if (!driver || driver.shopBranchId !== branchId) {
        throw ApiError_1.ApiError.badRequest("That driver isn't one of this branch's drivers.");
    }
    if (driver.status !== client_1.DriverStatus.VERIFIED) {
        throw ApiError_1.ApiError.badRequest(`${driver.fullName} hasn't been approved by NearCart yet.`);
    }
    const isFresh = driver.lastLocationAt != null &&
        driver.lastLocationAt.getTime() >= Date.now() - env_1.env.DRIVER_LOCATION_STALE_MINUTES * 60_000;
    if (!driver.isAvailableForAssignment || !isFresh) {
        throw ApiError_1.ApiError.conflict(`${driver.fullName} is offline right now. Pick another driver or let NearCart choose.`);
    }
    if (driver._count.assignedOrders > 0) {
        throw ApiError_1.ApiError.conflict(`${driver.fullName} is already on a delivery. Pick another driver or let NearCart choose.`);
    }
}
/**
 * Delivery batching (owner decision 2026-09-26): an order NearCart priced as one combined trip
 * with another shop's order must stay on NearCart's driver, so the shop cannot pick its own —
 * the customer was charged one trip. Only while a sibling is still alive; if every other shop of
 * the checkout was rejected/cancelled the order is an ordinary one again.
 */
async function hasLiveBasketSiblings(db, order) {
    if (!order.combinedDelivery || !order.checkoutGroupId)
        return false;
    const sibling = await db.salesOrder.findFirst({
        where: {
            checkoutGroupId: order.checkoutGroupId,
            id: { not: order.id },
            status: { notIn: [client_1.SalesOrderStatus.CANCELLED, client_1.SalesOrderStatus.REJECTED] },
        },
        select: { id: true },
    });
    return sibling !== null;
}
async function assertNotCombinedDelivery(order) {
    if (await hasLiveBasketSiblings(prisma_1.prisma, order)) {
        throw ApiError_1.ApiError.badRequest("This order is delivered together with the customer's order from another shop, so NearCart's driver will collect it.");
    }
}
/**
 * Runs the batching dispatcher and reports what happened to ONE order: assigned (returns the fresh
 * row), held on purpose (waiting to combine — not a failure), or left without a driver.
 */
async function dispatchAndReport(organizationId, orderId, reason) {
    // The shop asked for THIS order: the run must consider it even past the automatic-dispatch age
    // cap, or "Find a driver" on an older order could never succeed.
    await (0, dispatch_service_1.runDispatch)(reason, { orderIds: [orderId] });
    const current = await prisma_1.prisma.salesOrder.findFirst({
        where: { id: orderId, organizationId },
        include: {
            items: true,
            branch: true,
            customer: true,
            assignedDriver: { select: { id: true, fullName: true, phone: true, vehicleType: true } },
        },
    });
    return {
        order: current,
        assigned: Boolean(current?.assignedDriverId),
        held: (0, dispatch_service_1.getDispatchHold)(orderId) !== null,
    };
}
/** When to look at an order that was packed early: to ask for an own driver, or to say none was found. */
function driverCheckAt(readyAt, mode) {
    return mode === client_1.DriverDispatchMode.OWN_DRIVER ? readyAt : new Date(readyAt.getTime() + 5 * 60_000);
}
/**
 * Transitions CONFIRMED -> READY, the first of the two previously-dead SalesOrderStatus
 * transitions to get wired up. Separate step from assign-driver (below) since the shop may mark
 * an order ready for pickup before a driver has been assigned — matching the locked
 * PHASE1_REQUIREMENTS.md contract (`PATCH /:id/mark-ready` is distinct from
 * `POST /:id/assign-driver`).
 */
async function markSalesOrderReady(organizationId, orderId, actorUserId, dispatch = {}) {
    const order = await getSalesOrderById(organizationId, orderId);
    if (order.status !== client_1.SalesOrderStatus.CONFIRMED) {
        throw ApiError_1.ApiError.badRequest(order.status === client_1.SalesOrderStatus.READY ? "This order is already marked ready" : "Only confirmed orders can be marked ready");
    }
    // "Let NearCart choose" is the default, so callers that send no choice (the web dashboard, older
    // app builds) keep today's behaviour exactly.
    const dispatchMode = dispatch.mode ?? client_1.DriverDispatchMode.NEARCART;
    // Packed long before the hour the customer chose: nobody is sent yet, only the choice is kept.
    const readyAt = (0, deliveryWindow_1.collectableFrom)(order.deliverFrom);
    const early = readyAt.getTime() > Date.now();
    if (dispatchMode === client_1.DriverDispatchMode.OWN_DRIVER) {
        await assertNotCombinedDelivery(order);
        if (!early) {
            if (!dispatch.driverId) {
                throw ApiError_1.ApiError.badRequest("Pick one of your drivers.");
            }
            await assertOwnDriverAvailable(order.branchId, dispatch.driverId);
        }
    }
    // Distance-based driver fare (branch pickup-point <-> delivery address), computed here — before
    // entering the transaction — so it can be written as literal data in the same atomic
    // `updateMany` below rather than a separate round-trip. Both null when either coordinate set is
    // missing (see doc comments on SalesOrder.estimatedDistanceKm/driverDeliveryFee in
    // schema.prisma); the earnings summary falls back to the flat DRIVER_DELIVERY_FEE rate for those
    // rows. Deliberately distinct from findNearestFreeDriver's branch<->candidate-driver distance —
    // do not conflate the two.
    const branchCoords = order.branch?.latitude != null && order.branch?.longitude != null
        ? { latitude: order.branch.latitude, longitude: order.branch.longitude }
        : null;
    const deliveryCoords = parseDeliveryAddressCoords(order.deliveryAddress);
    const estimatedDistanceKm = branchCoords && deliveryCoords ? haversineDistanceKm(branchCoords, deliveryCoords) : null;
    const driverDeliveryFee = estimatedDistanceKm != null ? computeDriverFare(estimatedDistanceKm) : null;
    const updated = await prisma_1.prisma.$transaction(async (tx) => {
        // Guard against a concurrent request racing this same transition: `updateMany` compiles to a
        // single atomic `UPDATE ... WHERE` statement on any engine, so only one concurrent caller can
        // ever flip CONFIRMED -> READY for this row.
        const { count } = await tx.salesOrder.updateMany({
            where: { id: orderId, organizationId, status: client_1.SalesOrderStatus.CONFIRMED },
            data: {
                status: client_1.SalesOrderStatus.READY,
                readyAt,
                shopCallAt: early ? driverCheckAt(readyAt, dispatchMode) : null,
                readyById: actorUserId,
                estimatedDistanceKm,
                driverDeliveryFee: driverDeliveryFee != null ? (0, decimal_1.toDecimal)(driverDeliveryFee) : null,
                driverDispatchMode: dispatchMode,
                // "Needs more time to pack" is over; from here on it is the driver's.
                deliveryDelay: client_1.Prisma.DbNull,
            },
        });
        if (count === 0) {
            throw ApiError_1.ApiError.conflict("This order has just changed. It may already be marked ready");
        }
        const result = await tx.salesOrder.findUniqueOrThrow({ where: { id: orderId } });
        await (0, audit_service_1.createAuditLog)(tx, {
            organizationId,
            actorUserId,
            action: client_1.AuditAction.ORDER_READY,
            entityType: "SalesOrder",
            entityId: result.id,
            before: order,
            after: result,
        });
        return result;
    }, INTERACTIVE_TRANSACTION_OPTIONS);
    if (updated.externalOrderId) {
        void (0, order_event_webhook_service_1.notifyOrderEvent)({
            externalOrderId: updated.externalOrderId,
            status: updated.status,
            eventType: "READY",
        });
    }
    if (early)
        return updated;
    if (dispatchMode === client_1.DriverDispatchMode.OWN_DRIVER) {
        try {
            return await assignDriverToSalesOrder(organizationId, updated.id, actorUserId, dispatch.driverId);
        }
        catch (error) {
            // Lost a race since the pre-check (the driver just took another order or went offline).
            // The order is packed either way; leave it READY and ask the shop to pick again.
            console.warn(`[sales-orders] Own-driver assignment failed for order ${updated.id}`, error);
            void notifyStaffOwnDriverNeeded(organizationId, updated, "UNAVAILABLE");
            return updated;
        }
    }
    // A counter sale (walk-in/phone/WhatsApp entered by staff) has no delivery address, so no
    // driver can ever be matched to it — the dispatcher skips it. Before this check every such
    // "Mark ready" still ended in a loud "Driver auto-assignment failed — assign manually" push and
    // alert for an order nobody meant to deliver.
    if (updated.source !== client_1.OrderSource.APP && !deliveryCoords) {
        return updated;
    }
    // Dispatch (2026-09-26): the batching dispatcher decides — assign now (alone, with the rest of the
    // customer's basket, or stacked for Saver), or hold briefly to combine. Best-effort: a failure
    // leaves the order READY and unassigned, and the dispatch tick retries every few seconds.
    try {
        const outcome = await dispatchAndReport(organizationId, updated.id, "mark-ready");
        if (outcome.assigned && outcome.order)
            return outcome.order;
        if (outcome.held)
            return outcome.order ?? updated;
    }
    catch (error) {
        console.warn(`[sales-orders] Dispatch after mark-ready failed for order ${updated.id}`, error);
    }
    // Neither assigned nor deliberately held: nobody is free right now. Tell the shop; the dispatch
    // tick keeps trying and assigns as soon as a driver frees up.
    void notifyStaffOfAutoAssignFailure(organizationId, updated);
    return updated;
}
/**
 * Re-dispatch a READY order that has no driver — after an own driver declined/timed out, or when
 * the shop changes its mind. OWN_DRIVER assigns the picked driver (or fails with the reason, order
 * untouched); NEARCART runs the same nearest-free-driver match as mark-ready.
 */
async function dispatchSalesOrder(organizationId, orderId, actorUserId, dispatch) {
    const order = await getSalesOrderById(organizationId, orderId);
    if (order.status !== client_1.SalesOrderStatus.READY) {
        throw ApiError_1.ApiError.badRequest("Only packed orders waiting for a driver can be dispatched");
    }
    if (order.assignedDriverId) {
        throw ApiError_1.ApiError.conflict("This order already has a driver");
    }
    if (order.readyAt && order.readyAt.getTime() > Date.now()) {
        if (dispatch.mode === client_1.DriverDispatchMode.OWN_DRIVER)
            await assertNotCombinedDelivery(order);
        await prisma_1.prisma.salesOrder.updateMany({
            where: { id: orderId, organizationId, status: client_1.SalesOrderStatus.READY, assignedDriverId: null },
            data: { driverDispatchMode: dispatch.mode, shopCallAt: driverCheckAt(order.readyAt, dispatch.mode) },
        });
        return getSalesOrderById(organizationId, orderId);
    }
    if (dispatch.mode === client_1.DriverDispatchMode.OWN_DRIVER) {
        if (!dispatch.driverId) {
            throw ApiError_1.ApiError.badRequest("Pick one of your drivers.");
        }
        await assertNotCombinedDelivery(order);
        await assertOwnDriverAvailable(order.branchId, dispatch.driverId);
    }
    await prisma_1.prisma.salesOrder.updateMany({
        where: { id: orderId, organizationId, status: client_1.SalesOrderStatus.READY, assignedDriverId: null },
        data: { driverDispatchMode: dispatch.mode, pickupProblem: client_1.Prisma.DbNull },
    });
    if (dispatch.mode === client_1.DriverDispatchMode.OWN_DRIVER) {
        return assignDriverToSalesOrder(organizationId, orderId, actorUserId, dispatch.driverId);
    }
    // A person asks again, so drivers who missed or declined it may be asked again. With one driver
    // around, a single missed ring otherwise left the order without a driver for good. A combined
    // basket needs one driver for all its orders, so the ones still waiting start over together.
    await prisma_1.prisma.salesOrder.updateMany({
        where: {
            status: client_1.SalesOrderStatus.READY,
            assignedDriverId: null,
            OR: [
                { id: orderId },
                ...(order.combinedDelivery && order.checkoutGroupId
                    ? [{ checkoutGroupId: order.checkoutGroupId, combinedDelivery: true, driverDispatchMode: client_1.DriverDispatchMode.NEARCART }]
                    : []),
            ],
        },
        data: { declinedByDriverIds: await (0, driver_ratings_service_1.avoidedDriversOf)(prisma_1.prisma, order.customerKey) },
    });
    try {
        const outcome = await dispatchAndReport(organizationId, orderId, "re-dispatch");
        if ((outcome.assigned || outcome.held) && outcome.order)
            return outcome.order;
    }
    catch (error) {
        console.warn(`[sales-orders] Dispatch on re-dispatch failed for order ${orderId}`, error);
    }
    const current = await getSalesOrderById(organizationId, orderId);
    void notifyStaffOfAutoAssignFailure(organizationId, current);
    return current;
}
/**
 * Whether staff may take this order away from its driver. A shared trip moves as a whole, so only
 * while the driver has collected nothing on it, and only to a driver the dispatcher picks
 * (`poolOnly`): a shop's own driver can't collect another shop's order.
 */
async function getDriverReplacement(db, order, canAccess) {
    if (order.status !== client_1.SalesOrderStatus.READY || order.pickedUpAt || !order.assignedDriverId || !order.assignedAt)
        return null;
    const siblings = order.deliveryTripId
        ? await db.salesOrder.findMany({
            where: { deliveryTripId: order.deliveryTripId, id: { not: order.id }, status: { in: exports.ACTIVE_DRIVER_ORDER_STATUSES } },
            select: { id: true, organizationId: true, branchId: true, status: true, pickedUpAt: true, externalOrderId: true, declinedByDriverIds: true, goodsPaymentMode: true },
        })
        : [];
    if (siblings.some((sibling) => sibling.status !== client_1.SalesOrderStatus.READY || sibling.pickedUpAt || !canAccess(sibling)))
        return null;
    return { siblings, poolOnly: siblings.length > 0 || (await hasLiveBasketSiblings(db, order)) };
}
/**
 * Release exactly the assignment shown to staff, then hand the order to the shop's chosen own
 * driver or ask the pool. An own driver who can't take it is refused before anything changes.
 */
async function replaceSalesOrderDriver(organizationId, orderId, actorUserId, expected, canAccess) {
    const driverId = expected.expectedDriverId;
    const assignedAt = new Date(expected.expectedAssignedAt);
    // The old assignment is the idempotency key; there can only be one release of it.
    const releaseId = `staff-driver-release-${(0, node_crypto_1.createHash)("sha256")
        .update(JSON.stringify([orderId, driverId, assignedAt.toISOString()])).digest("hex")}`;
    const ownDriverId = expected.dispatchMode === client_1.DriverDispatchMode.OWN_DRIVER ? expected.driverId : undefined;
    if (ownDriverId && !(await prisma_1.prisma.auditLog.findUnique({ where: { id: releaseId }, select: { id: true } }))) {
        const order = await getSalesOrderById(organizationId, orderId);
        if (ownDriverId === driverId)
            throw ApiError_1.ApiError.badRequest("Pick a different driver.");
        await assertOwnDriverAvailable(order.branchId, ownDriverId);
    }
    let refunds = [];
    const released = await prisma_1.prisma.$transaction(async (tx) => {
        const previous = await tx.auditLog.findUnique({ where: { id: releaseId }, select: { id: true } });
        if (previous)
            return null;
        const order = await tx.salesOrder.findFirst({ where: { id: orderId, organizationId } });
        if (!order)
            throw ApiError_1.ApiError.notFound("Sales order not found");
        if (!canAccess(order))
            throw ApiError_1.ApiError.forbidden("You do not have access to this branch");
        const replacement = order.assignedDriverId === driverId && order.assignedAt?.getTime() === assignedAt.getTime()
            ? await getDriverReplacement(tx, order, canAccess)
            : null;
        if (!replacement)
            throw ApiError_1.ApiError.conflict("This assignment changed or cannot be replaced here. Refresh the order.");
        if (ownDriverId && replacement.poolOnly) {
            throw ApiError_1.ApiError.badRequest("This driver collects several orders on one trip, so NearCart picks the next driver.");
        }
        const { count } = await tx.salesOrder.updateMany({
            where: {
                id: orderId, organizationId, status: client_1.SalesOrderStatus.READY, pickedUpAt: null,
                assignedDriverId: driverId, assignedAt, deliveryTripId: order.deliveryTripId,
            },
            data: {
                assignedDriverId: null, assignedById: null, assignedAt: null, arrivedForPickupAt: null, pickupProblem: client_1.Prisma.DbNull, deliveryDelay: client_1.Prisma.DbNull,
                deliveryTripId: null,
                driverDispatchMode: ownDriverId ? client_1.DriverDispatchMode.OWN_DRIVER : client_1.DriverDispatchMode.NEARCART,
                declinedByDriverIds: [...new Set([...parseDeclinedDriverIds(order.declinedByDriverIds), driverId])],
            },
        });
        if (count !== 1)
            throw ApiError_1.ApiError.conflict("This assignment changed. Refresh the order.");
        await (0, audit_service_1.createAuditLog)(tx, {
            id: releaseId, organizationId, actorUserId, action: client_1.AuditAction.UPDATE,
            entityType: "SalesOrder", entityId: orderId,
            before: { assignedDriverId: driverId, assignedAt, deliveryTripId: order.deliveryTripId },
            after: { assignedDriverId: null },
            meta: expected.reason
                ? { reason: "STAFF_REPLACED", staffReason: expected.reason }
                : { reason: "STAFF_REPORTED_NO_SHOW" },
        });
        for (const sibling of replacement.siblings) {
            const released = await tx.salesOrder.updateMany({
                where: { id: sibling.id, deliveryTripId: order.deliveryTripId, assignedDriverId: driverId, status: client_1.SalesOrderStatus.READY, pickedUpAt: null },
                data: {
                    assignedDriverId: null, assignedById: null, assignedAt: null, arrivedForPickupAt: null, pickupProblem: client_1.Prisma.DbNull, deliveryDelay: client_1.Prisma.DbNull, deliveryTripId: null,
                    declinedByDriverIds: [...new Set([...parseDeclinedDriverIds(sibling.declinedByDriverIds), driverId])],
                },
            });
            if (released.count !== 1)
                throw ApiError_1.ApiError.conflict("This trip changed. Refresh the order.");
            await (0, audit_service_1.createAuditLog)(tx, {
                organizationId: sibling.organizationId, actorUserId, action: client_1.AuditAction.ORDER_DRIVER_DECLINE,
                entityType: "SalesOrder", entityId: sibling.id,
                before: { assignedDriverId: driverId, deliveryTripId: order.deliveryTripId },
                after: { assignedDriverId: null },
                meta: { reason: "STAFF_REPLACED", requestedOnOrderId: orderId },
            });
        }
        refunds = await (0, goods_payments_ledger_1.openGoodsRefunds)(tx, driverId, [order, ...replacement.siblings], client_1.GoodsRefundReason.DRIVER_CHANGED);
        return { ...order, siblings: replacement.siblings };
    }, INTERACTIVE_TRANSACTION_OPTIONS);
    void (0, goods_payments_ledger_1.tellAboutRefunds)(refunds);
    if (!released)
        return getSalesOrderById(organizationId, orderId);
    await (0, dispatch_service_1.refreshTrip)(released.deliveryTripId);
    for (const sibling of released.siblings) {
        if (sibling.externalOrderId)
            void (0, order_event_webhook_service_1.notifyOrderEvent)({ externalOrderId: sibling.externalOrderId, status: client_1.SalesOrderStatus.READY, eventType: "DRIVER_UNASSIGNED" });
    }
    void (0, push_notification_service_1.sendPushToDriver)(driverId, {
        title: "Pickup assignment ended",
        body: `The shop requested another driver for order #${released.orderNumber}${released.siblings.length ? " and the rest of this trip" : ""}.`,
        data: { type: "ORDER_UNASSIGNED", orderId },
        channelId: "order_alert",
    }).catch((error) => console.warn("[sales-orders] Failed to notify replaced driver", error));
    try {
        if (ownDriverId)
            return await assignDriverToSalesOrder(organizationId, orderId, actorUserId, ownDriverId);
        const outcome = await dispatchAndReport(organizationId, orderId, "staff-driver-replacement");
        if (outcome.assigned && outcome.order)
            return outcome.order;
    }
    catch (error) {
        console.warn(`[sales-orders] Replacement dispatch failed for ${orderId}`, error);
    }
    const current = await getSalesOrderById(organizationId, orderId);
    // Lost a race since the check above: the order waits for the shop to pick again.
    if (ownDriverId && !current.assignedDriverId)
        void notifyStaffOwnDriverNeeded(organizationId, current, "UNAVAILABLE");
    if (!current.assignedDriverId && current.status === client_1.SalesOrderStatus.READY && current.externalOrderId) {
        void (0, order_event_webhook_service_1.notifyOrderEvent)({ externalOrderId: current.externalOrderId, status: current.status, eventType: "DRIVER_UNASSIGNED" });
    }
    return current;
}
/**
 * Assigns a driver to a READY order. Drivers are a platform-wide pool (a standalone `Driver`
 * model, not an OrganizationMembership) — see PHASE1_REQUIREMENTS.md's locked 2026-07-24 decision
 * — so any org's staff may assign any VERIFIED driver, without an organization-membership check
 * on the driver itself. See modules/driver-orders for the driver-side pickup/deliver transitions.
 */
/**
 * `actorUserId` is nullable: the nearest-free-driver auto-assign path (called from
 * `markSalesOrderReady` below, right after a READY transition) has no authenticated staff user
 * behind it — the system picked the driver, not a person. `assignedById` is a nullable FK
 * (`SalesOrder.assignedById String?`) and `createAuditLog`'s `actorUserId` is already nullable, so
 * this mirrors the same pattern already used for `cancelSalesOrder`/`rejectSalesOrder`. The
 * manual assign-driver controller continues to pass a real string.
 */
async function assignDriverToSalesOrder(organizationId, orderId, actorUserId, driverId) {
    const order = await getSalesOrderById(organizationId, orderId);
    if (order.status !== client_1.SalesOrderStatus.READY) {
        throw ApiError_1.ApiError.badRequest("Mark the order ready first, then choose a driver");
    }
    // A person hand-picking a driver for one part of a combined basket would split a trip the
    // customer was charged as one; only the dispatcher (actorUserId null) assigns those.
    if (actorUserId) {
        await assertNotCombinedDelivery(order);
    }
    if (order.assignedDriverId) {
        throw ApiError_1.ApiError.conflict("This order already has a driver");
    }
    const driver = await prisma_1.prisma.driver.findUnique({
        where: { id: driverId },
        select: { id: true, fullName: true, status: true, shopBranchId: true, isAvailableForAssignment: true, lastLocationAt: true },
    });
    if (!driver) {
        throw ApiError_1.ApiError.notFound("Driver not found");
    }
    if (driver.status !== client_1.DriverStatus.VERIFIED) {
        throw ApiError_1.ApiError.badRequest("Only verified drivers can be assigned to orders");
    }
    // Shop-owned drivers (2026-09-24): never another shop's orders; and an OWN_DRIVER order only
    // ever goes to the branch's own drivers.
    if (driver.shopBranchId && driver.shopBranchId !== order.branchId) {
        throw ApiError_1.ApiError.badRequest("This driver works only for another shop");
    }
    if (order.driverDispatchMode === client_1.DriverDispatchMode.OWN_DRIVER && driver.shopBranchId !== order.branchId) {
        throw ApiError_1.ApiError.badRequest("This order is set to use your own drivers. Pick one of them or let NearCart choose.");
    }
    // Audit fix 2026-12-09: a person could hand an order to a driver who was offline (or whose phone
    // had gone quiet) — the staff picker lists every verified driver — and the order then sat with
    // nobody until the no-show watchdog released it. Same rule the own-driver picker already had.
    if (actorUserId) {
        const isFresh = driver.lastLocationAt != null &&
            driver.lastLocationAt.getTime() >= Date.now() - env_1.env.DRIVER_LOCATION_STALE_MINUTES * 60_000;
        if (!driver.isAvailableForAssignment || !isFresh) {
            throw ApiError_1.ApiError.conflict(`${driver.fullName} is offline right now. Pick an online driver or let NearCart choose.`);
        }
    }
    const updated = await prisma_1.prisma.$transaction(async (tx) => {
        // Bug fixed 2026-07-28: this previously took a Postgres row lock via
        // `tx.$queryRaw\`SELECT id FROM "Driver" WHERE id = ${driverId} FOR UPDATE\`` to serialize
        // concurrent assignment attempts for the same driver before re-checking activeAssignmentCount.
        // `FOR UPDATE` is not valid SQLite/libSQL syntax at all — verified live against this Turso DB,
        // it throws `SQL_PARSE_ERROR: near FOR` — so since today's Postgres -> Turso migration this
        // function has thrown on literally every call, not just raced under concurrency. Even setting
        // that aside, SQLite/libSQL has no per-row locking to fall back to (locking is whole-database),
        // so a straight port to some other "lock the row" primitive wouldn't have closed the race
        // either. Fixed by folding the "driver has no other active delivery" check into the SAME atomic
        // UPDATE statement that flips READY -> assigned via a NOT EXISTS subquery: a single SQL
        // statement is atomic on SQLite/libSQL regardless of isolation level, so the check-then-set race
        // is closed by the statement itself rather than by a preceding lock. Verified this exact
        // UPDATE...NOT EXISTS shape parses and executes against the live Turso DB.
        // `"assignedDriverId" IS NULL` (audit fix 2026-12-09): without it an assign that raced the
        // dispatcher (or a second staff member) silently took the order off the driver who already had
        // it — that driver was never told, and their trip kept a stop for an order no longer theirs.
        const goodsPaymentModes = await (0, goods_payments_rules_1.goodsPaymentModesFor)(tx, [orderId], driverId);
        const affected = await tx.$executeRaw `
      UPDATE "SalesOrder"
      SET "assignedDriverId" = ${driverId},
          "assignedById" = ${actorUserId},
          "assignedAt" = ${new Date()},
          "assignmentPhotosRequired" = ${env_1.env.DRIVER_PHOTOS_REQUIRED},
          "assignmentPackageProofRequired" = ${env_1.env.DRIVER_PICKUP_PACKAGE_PROOF_REQUIRED},
          "goodsPaymentMode" = ${(0, goods_payments_rules_1.goodsPaymentModeSql)(goodsPaymentModes)}
      WHERE "id" = ${orderId}
        AND "organizationId" = ${organizationId}
        AND "status" = ${client_1.SalesOrderStatus.READY}
        AND "assignedDriverId" IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM "SalesOrder" AS "other"
          WHERE "other"."assignedDriverId" = ${driverId}
            AND "other"."id" != ${orderId}
            AND "other"."status" IN (${client_1.SalesOrderStatus.READY}, ${client_1.SalesOrderStatus.OUT_FOR_DELIVERY})
        )
    `;
        if (affected === 0) {
            // The atomic UPDATE above is what actually prevents double-booking; this second read is
            // best-effort and only picks which error message to surface (a tiny race window exists
            // between the UPDATE and this SELECT, but it can only misattribute the reason, never allow
            // an incorrect assignment through).
            const stillReady = await tx.salesOrder.findFirst({
                where: { id: orderId, organizationId, status: client_1.SalesOrderStatus.READY },
                select: { id: true, assignedDriverId: true },
            });
            if (!stillReady) {
                throw ApiError_1.ApiError.conflict("This order has just changed. It may already have a driver");
            }
            if (stillReady.assignedDriverId) {
                throw ApiError_1.ApiError.conflict("This order already has a driver");
            }
            throw ApiError_1.ApiError.conflict("Driver already has another active delivery assigned");
        }
        // Assigned on its own, so it pays its own fare — not the share it had on a trip it left.
        const result = await tx.salesOrder.update({
            where: { id: orderId },
            data: { driverDeliveryFee: order.estimatedDistanceKm != null ? (0, decimal_1.toDecimal)(computeDriverFare(order.estimatedDistanceKm)) : null },
            include: {
                items: true,
                branch: true,
                customer: true,
                assignedDriver: {
                    select: { id: true, fullName: true, phone: true, vehicleType: true },
                },
            },
        });
        await (0, audit_service_1.createAuditLog)(tx, {
            organizationId,
            actorUserId,
            action: client_1.AuditAction.ORDER_ASSIGN_DRIVER,
            entityType: "SalesOrder",
            entityId: order.id,
            before: { assignedDriverId: order.assignedDriverId },
            after: { assignedDriverId: result.assignedDriverId },
            meta: { driverId },
        });
        return result;
    }, INTERACTIVE_TRANSACTION_OPTIONS);
    if (updated.externalOrderId) {
        void (0, order_event_webhook_service_1.notifyOrderEvent)({
            externalOrderId: updated.externalOrderId,
            status: updated.status,
            eventType: "DRIVER_ASSIGNED",
            assignedDriver: updated.assignedDriver
                ? {
                    fullName: updated.assignedDriver.fullName,
                    phone: updated.assignedDriver.phone,
                    vehicleType: updated.assignedDriver.vehicleType,
                }
                : null,
        });
    }
    // `sendPushToDriver` only wraps the actual Expo API call in a try/catch internally — its
    // leading `deviceToken.findMany` lookup is not guarded, so a transient DB error there would
    // otherwise become an unhandled promise rejection on this fire-and-forget call and crash the
    // process (same bug class documented elsewhere this session).
    void (0, push_notification_service_1.sendPushToDriver)(driverId, {
        title: "New delivery assigned",
        body: `You've been assigned order #${updated.orderNumber}.${(0, goods_payments_rules_1.cashNeededNote)([updated])}`,
        data: { salesOrderId: updated.id },
        channelId: "order_alert",
    }).catch((error) => {
        console.warn(`[sales-orders] Failed to notify driver ${driverId} of assignment for order ${updated.id}`, error);
    });
    return updated;
}
/* ────────────────────────────────────────────────────────────────────────────────────────────
 * Shop-side PARTIAL FULFILMENT with customer approval.
 *
 * "The customer ordered 5 things, I only have 3 of them." Instead of confirming (which would
 * deduct stock the shop doesn't have and hand the customer an order they never agreed to) or
 * rejecting outright (which loses the sale), the shop proposes a REDUCED order and the customer
 * approves or refuses it in the NearCart app.
 *
 * Three invariants hold this together, and all three are load-bearing:
 *
 *  1. The order STAYS `PENDING` for the whole negotiation. Nothing is committed until the
 *     customer says yes, so `SalesOrderStatus` needs no new value — and therefore this feature
 *     needs no migration, which matters a lot on this repo's hand-applied-DDL Turso database.
 *     The proposal lives in the existing `SalesOrder.deliveryAddress` Json column, the same
 *     precedent the `payment` block already set (see utils/orderPayment.ts).
 *  2. STOCK ONLY MOVES ON ACCEPTANCE, for the FINAL quantities, exactly once — through the same
 *     `deductStockForSalesOrder` helper `confirmSalesOrder` uses. Proposing touches neither
 *     `InventoryLedger` nor `SalesOrderItem`: a proposal the customer refuses must leave the
 *     order's books completely untouched.
 *  3. The order-confirmation sweep must NOT auto-cancel an order that is waiting on a customer.
 *     Proposing pushes `confirmationDeadlineAt` out to the proposal's own `expiresAt`, and the
 *     sweep additionally skips any order still legitimately AWAITING_CUSTOMER — see
 *     jobs/order-confirmation-sweep.ts. Getting that wrong silently kills live orders.
 * ──────────────────────────────────────────────────────────────────────────────────────────── */
const PARTIAL_DECLINE_REASON = "Customer declined the revised order";
const PARTIAL_EXPIRY_REASON = "Customer did not respond to the revised order";
/**
 * How long the shop gets to confirm a revised order the customer has already approved. The
 * customer has said yes and is waiting, so this is deliberately tighter than a fresh order's SLA
 * — the sweep's normal auto-cancel then applies, which is the correct outcome: a shop that has
 * gone quiet after promising a reduced order should release the customer, not hold them.
 */
const PARTIAL_SHOP_CONFIRM_WINDOW_MS = 30 * 60 * 1000;
function decimalToNumber(value) {
    return Number((0, decimal_1.toDecimal)(value).toString());
}
/** Money is stored as `Decimal` but travels to the clients as JSON numbers — keep it to paise. */
function roundMoney(value) {
    return Math.round(value * 100) / 100;
}
/**
 * Re-derives one line's money at a reduced quantity, following `prepareSalesOrderItems`' formula
 * exactly (lineBase - discount + tax). The per-line `discountAmount` is an absolute figure, so it
 * is scaled by the quantity ratio — the only sane reading of "half the units, half the line
 * discount". Bridged NearCart orders carry `taxRate`/`discountAmount` of 0 on every line (see
 * createBridgedSalesOrder), so for them this reduces to quantity × unitPrice.
 */
function recomputeLine(item, toQuantity) {
    const originalQuantity = (0, decimal_1.toDecimal)(item.quantity);
    const lineBase = toQuantity.mul(item.unitPrice);
    const discountAmount = originalQuantity.isZero()
        ? (0, decimal_1.toDecimal)(0)
        : (0, decimal_1.toDecimal)(item.discountAmount).mul(toQuantity).div(originalQuantity);
    const taxAmount = lineBase.mul(item.taxRate).div(100);
    return {
        item,
        toQuantity,
        lineBase,
        discountAmount,
        taxAmount,
        lineTotal: lineBase.minus(discountAmount).plus(taxAmount),
    };
}
function sumLines(lines) {
    return lines.reduce((totals, line) => ({
        subtotal: totals.subtotal.plus(line.lineBase),
        taxTotal: totals.taxTotal.plus(line.taxAmount),
        discountTotal: totals.discountTotal.plus(line.discountAmount),
        total: totals.total.plus(line.lineTotal),
    }), { subtotal: (0, decimal_1.toDecimal)(0), taxTotal: (0, decimal_1.toDecimal)(0), discountTotal: (0, decimal_1.toDecimal)(0), total: (0, decimal_1.toDecimal)(0) });
}
/**
 * What the customer would owe if they accept. Only the ITEM total changes — the delivery fee and
 * any weather surcharge stay exactly as they were, because a driver still makes the same ride to
 * the same address. Returns null when the order has no `payment` block at all (a walk-in/phone
 * order, or a push from a NearCart old enough to predate that block): there is no
 * "amount payable" concept for those, and inventing one would be worse than saying nothing.
 */
function computeProposedAmountPayable(payment, proposedItemTotal) {
    if (!payment || payment.amountPayable == null) {
        return null;
    }
    const gross = proposedItemTotal + (payment.deliveryFee ?? 0) + (payment.weatherSurchargeFee ?? 0);
    // A discount can never exceed what is left of the order — otherwise a big enough coupon on a
    // heavily-reduced basket would hand the customer money. NearCart re-checks its own coupon
    // minimum-spend rules on top of this (see its partial-response service); this is the backstop.
    return roundMoney(Math.max(0, gross - Math.min(payment.discountTotal ?? 0, gross)));
}
/**
 * Builds the proposal payload from a shop's `{ salesOrderItemId, availableQuantity }` list.
 * Validation-only — it writes nothing.
 */
function buildPartialFulfilmentProposal(order, input, replacements) {
    const itemsById = new Map(order.items.map((item) => [item.id, item]));
    const requestedById = new Map();
    for (const requested of input.items) {
        const item = itemsById.get(requested.salesOrderItemId);
        if (!item) {
            throw ApiError_1.ApiError.badRequest("One of the items in this proposal is not part of this order");
        }
        if (requestedById.has(requested.salesOrderItemId)) {
            throw ApiError_1.ApiError.badRequest("Each item can only appear once in a partial-fulfilment proposal");
        }
        const availableQuantity = (0, decimal_1.toDecimal)(requested.availableQuantity);
        if (availableQuantity.isNegative()) {
            throw ApiError_1.ApiError.badRequest("Available quantity cannot be negative");
        }
        if (availableQuantity.greaterThan(item.quantity)) {
            throw ApiError_1.ApiError.badRequest(`You cannot supply more ${item.productNameSnapshot} than the customer ordered — use the ordered quantity or less`);
        }
        requestedById.set(requested.salesOrderItemId, availableQuantity);
    }
    // Items the shop said nothing about are unchanged — a proposal only ever has to name what it
    // is changing.
    const lines = order.items.map((item) => recomputeLine(item, requestedById.get(item.id) ?? (0, decimal_1.toDecimal)(item.quantity)));
    const keptLines = lines.filter((line) => line.toQuantity.greaterThan(0));
    // Photo items the customer already accepted still make an order on their own, and so does
    // something offered instead (if the customer refuses that too, they cancel the order).
    if (keptLines.length === 0 && (0, photoItems_1.acceptedPhotoTotal)(order.photoItems) === 0 && replacements.length === 0) {
        throw ApiError_1.ApiError.badRequest("You cannot supply any of this order — reject the order instead of proposing a partial fulfilment");
    }
    const changedLines = lines.filter((line) => !line.toQuantity.equals((0, decimal_1.toDecimal)(line.item.quantity)));
    if (changedLines.length === 0) {
        throw ApiError_1.ApiError.badRequest("This proposal does not change the order — confirm it instead of asking the customer to approve it");
    }
    const removedItems = changedLines
        .filter((line) => line.toQuantity.isZero())
        .map((line) => ({
        itemId: line.item.id,
        productId: line.item.productId,
        variantId: line.item.variantId,
        name: line.item.productNameSnapshot,
        variantName: line.item.variantNameSnapshot,
        quantity: decimalToNumber(line.item.quantity),
        lineTotal: roundMoney(decimalToNumber(line.item.lineTotal)),
        reason: null,
    }));
    const reducedItems = changedLines
        .filter((line) => line.toQuantity.greaterThan(0))
        .map((line) => ({
        itemId: line.item.id,
        productId: line.item.productId,
        variantId: line.item.variantId,
        name: line.item.productNameSnapshot,
        variantName: line.item.variantNameSnapshot,
        fromQuantity: decimalToNumber(line.item.quantity),
        toQuantity: decimalToNumber(line.toQuantity),
        lineTotal: roundMoney(decimalToNumber(line.lineTotal)),
    }));
    const totals = sumLines(keptLines);
    const proposedTotal = roundMoney(decimalToNumber(totals.total) + (0, photoItems_1.acceptedPhotoTotal)(order.photoItems));
    const now = new Date();
    const expiresAt = new Date(now.getTime() + env_1.env.PARTIAL_FULFILMENT_TIMEOUT_MINUTES * 60_000);
    const partialFulfilment = {
        state: "AWAITING_CUSTOMER",
        proposedAt: now.toISOString(),
        respondedAt: null,
        expiresAt: expiresAt.toISOString(),
        note: input.note?.trim() || null,
        removedItems,
        reducedItems,
        replacements,
        originalTotal: roundMoney(decimalToNumber(order.total)),
        proposedTotal,
        proposedAmountPayable: computeProposedAmountPayable((0, orderPayment_1.parseOrderPayment)(order.deliveryAddress), proposedTotal),
    };
    return { partialFulfilment, expiresAt, keptLines, totals };
}
/**
 * `POST /api/sales-orders/:id/propose-partial` — the shop's half of the flow.
 *
 * Deliberately writes NOTHING except the proposal itself: no stock movement, no SalesOrderItem
 * change, no status change. Everything is applied in one shot if (and only if) the customer
 * accepts — see `acceptPartialFulfilment`.
 */
async function proposePartialFulfilment(organizationId, orderId, actorUserId, input) {
    const order = await getSalesOrderById(organizationId, orderId);
    // Only a NearCart customer can answer a revised order. A counter sale (walk-in/phone, or any
    // staff-entered order) has nobody to ask, so a proposal would just sit until the sweep cancelled
    // the order as "customer did not respond" — edit the order's items instead.
    if (!order.externalOrderId) {
        throw ApiError_1.ApiError.badRequest("Only NearCart app orders can be sent back to the customer — edit this order's items instead");
    }
    if (!EDITABLE_ORDER_STATUSES.includes(order.status)) {
        throw ApiError_1.ApiError.badRequest(order.status === client_1.SalesOrderStatus.CONFIRMED
            ? "This order is already confirmed — a partial fulfilment can only be proposed before you confirm it"
            : `This order can no longer be changed (it is ${order.status.toLowerCase().replace(/_/g, " ")})`);
    }
    (0, add_items_service_1.assertCustomerNotAddingItems)(order);
    if ((0, photoItems_1.hasOpenPhotoItems)(order.photoItems)) {
        throw ApiError_1.ApiError.conflict("Finish the photo items (send prices and wait for the customer) before changing other items");
    }
    const existing = (0, partialFulfilment_1.parsePartialFulfilment)(order.deliveryAddress);
    if (existing?.state === "AWAITING_CUSTOMER") {
        throw ApiError_1.ApiError.conflict("This order is already waiting for the customer to review a revised order");
    }
    if (existing?.state === "CUSTOMER_ACCEPTED" || existing?.state === "ACCEPTED") {
        throw ApiError_1.ApiError.conflict("The customer already approved the revised order. Confirm it or reject the order if you can no longer supply it.");
    }
    const replacements = await (0, replacements_service_1.resolveReplacements)(order, input.items);
    const { partialFulfilment, expiresAt } = buildPartialFulfilmentProposal(order, input, replacements);
    if (order.confirmationDeadlineAt) {
        partialFulfilment.shopTimeLeftMs = Math.max(0, order.confirmationDeadlineAt.getTime() - Date.now());
    }
    // Atomic compare-and-swap on status, the same guard every other transition in this file uses:
    // a concurrent confirm/reject/cancel that lands between the checks above and this write must
    // win, not be silently overwritten by a proposal on an order that is no longer open.
    const { count } = await prisma_1.prisma.salesOrder.updateMany({
        where: { id: orderId, organizationId, status: { in: EDITABLE_ORDER_STATUSES }, updatedAt: order.updatedAt },
        data: {
            deliveryAddress: (0, json_1.toNullableJsonValue)((0, partialFulfilment_1.withPartialFulfilment)(order.deliveryAddress, partialFulfilment)),
            // The order is now waiting on a HUMAN, not on the shop, so the shop-SLA deadline the
            // order-confirmation sweep enforces no longer applies — it is replaced by the proposal's
            // own expiry. The sweep reads `partialFulfilment.state` too and skips anything still
            // legitimately awaiting a customer, so both halves of the guard agree.
            confirmationDeadlineAt: expiresAt,
        },
    });
    if (count === 0) {
        throw ApiError_1.ApiError.conflict("This order has just changed. It may already be confirmed or rejected");
    }
    const updated = await getSalesOrderById(organizationId, orderId);
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        organizationId,
        actorUserId,
        action: client_1.AuditAction.ORDER_PARTIAL_PROPOSE,
        entityType: "SalesOrder",
        entityId: updated.id,
        before: order,
        after: updated,
        meta: {
            removedItemCount: partialFulfilment.removedItems.length,
            reducedItemCount: partialFulfilment.reducedItems.length,
            replacementCount: replacements.length,
            originalTotal: partialFulfilment.originalTotal,
            proposedTotal: partialFulfilment.proposedTotal,
        },
    });
    if (updated.externalOrderId) {
        void (0, order_event_webhook_service_1.notifyOrderEvent)({
            externalOrderId: updated.externalOrderId,
            // Unchanged on purpose — the order really is still PENDING. NearCart maps that to
            // PENDING_CONFIRMATION, i.e. no local status move, and reacts to the eventType instead.
            status: updated.status,
            eventType: "PARTIAL_PROPOSED",
            partialFulfilment,
        });
    }
    return updated;
}
/**
 * Staff-facing alert for whatever the customer decided. Best-effort/never-throws, matching
 * `notifyStaffOfAutoAssignFailure`: the decision itself has already been committed by the time
 * this runs, so a push/log failure must not turn it into an error.
 */
async function notifyStaffOfPartialResponse(organizationId, order, outcome) {
    try {
        const named = (accepted) => ((0, partialFulfilment_1.parsePartialFulfilment)(order.deliveryAddress)?.replacements ?? [])
            .filter((replacement) => replacement.accepted === accepted)
            .map((replacement) => replacement.name)
            .join(", ");
        const [taken, refused] = [named(true), named(false)];
        const instead = `${taken ? ` They take ${taken} instead.` : ""}${refused ? ` They don't want ${refused}.` : ""}`;
        const copy = {
            // NOT "confirmed", and stock has NOT moved: the customer's yes hands the order back to this
            // shop, which still has to confirm it. This push is the shop's cue to act, so it has to say
            // so — the old wording told staff the job was done and nothing needed doing.
            ACCEPTED: {
                title: "Customer accepted — confirm to start packing",
                body: `Order #${order.orderNumber}: the customer agreed to the items you can supply.${instead} Confirm the order to commit it and update stock.`,
            },
            DECLINED: {
                title: "Customer declined — order cancelled",
                body: `Order #${order.orderNumber} was cancelled because the customer did not want the revised order.`,
            },
            EXPIRED: {
                title: "Revised order expired — order cancelled",
                body: `Order #${order.orderNumber} was cancelled because the customer never responded to your revised order.`,
            },
        }[outcome];
        const data = { salesOrderId: order.id, outcome };
        void (0, push_notification_service_1.sendPushToOrgStaff)(organizationId, { title: copy.title, body: copy.body, data, channelId: "order_alert" }, { branchId: order.branchId }).catch((error) => {
            console.warn(`[sales-orders] Failed to push partial-fulfilment ${outcome} alert for order ${order.id}`, error);
        });
        await (0, notifications_service_1.recordNotificationLog)(prisma_1.prisma, {
            organizationId,
            branchId: order.branchId,
            type: client_1.NotificationLogType.ORDER_PARTIAL_RESPONSE,
            title: copy.title,
            body: copy.body,
            data,
        });
    }
    catch (error) {
        console.warn(`[sales-orders] Failed to record partial-fulfilment ${outcome} notification for order ${order.id}`, error);
    }
}
function buildAcceptedPaymentBlock(deliveryAddress, proposal, revisedPayment) {
    const address = (0, partialFulfilment_1.parseDeliveryAddressObject)(deliveryAddress);
    const existing = address?.payment;
    if (typeof existing !== "object" || existing === null || Array.isArray(existing)) {
        return null;
    }
    const next = { ...existing };
    next.itemTotal = proposal.proposedTotal;
    if (revisedPayment?.discountTotal != null) {
        next.discountTotal = revisedPayment.discountTotal;
    }
    if (revisedPayment?.loyaltyDiscount != null) {
        next.loyaltyDiscount = revisedPayment.loyaltyDiscount;
    }
    if (revisedPayment?.couponCode !== undefined) {
        if (revisedPayment.couponCode) {
            next.couponCode = revisedPayment.couponCode;
        }
        else {
            delete next.couponCode;
        }
    }
    next.amountPayable =
        revisedPayment?.amountPayable != null ? revisedPayment.amountPayable : (proposal.proposedAmountPayable ?? next.amountPayable);
    return next;
}
/**
 * Applies a revised order the customer has already approved: drops the removed lines, reduces the
 * reduced ones, recomputes the order's money (including the bill NearCart re-derived and sent with
 * the acceptance) and marks the proposal ACCEPTED.
 *
 * Deliberately takes the transaction client and no status handling of its own — it is called from
 * inside `confirmSalesOrder`'s transaction, AFTER that function's atomic status claim and BEFORE
 * it re-reads the order to deduct stock. That ordering is the whole point: the deduction then
 * happens against the revised quantities through the one shared `deductStockForSalesOrder` path,
 * so there is no second copy of the ledger logic and no way to deduct the original quantities.
 */
async function applyAcceptedPartialFulfilment(tx, orderId, proposal) {
    const claimed = await tx.salesOrder.findUniqueOrThrow({
        where: { id: orderId },
        include: { items: true },
    });
    const removedIds = new Set(proposal.removedItems.map((entry) => entry.itemId));
    const reducedById = new Map(proposal.reducedItems.map((entry) => [entry.itemId, (0, decimal_1.toDecimal)(entry.toQuantity)]));
    const keptLines = [];
    for (const item of claimed.items) {
        if (removedIds.has(item.id)) {
            await tx.salesOrderItem.delete({ where: { id: item.id } });
            continue;
        }
        const toQuantity = reducedById.get(item.id);
        // An item the proposal never mentioned is unchanged; recomputing it at its own quantity is
        // a no-op that keeps the totals below derived from one single code path.
        const line = recomputeLine(item, toQuantity ?? (0, decimal_1.toDecimal)(item.quantity));
        keptLines.push(line);
        if (toQuantity) {
            await tx.salesOrderItem.update({
                where: { id: item.id },
                data: {
                    quantity: line.toQuantity,
                    discountAmount: line.discountAmount,
                    taxAmount: line.taxAmount,
                    lineTotal: line.lineTotal,
                },
            });
        }
    }
    for (const replacement of (0, partialFulfilment_1.takenReplacements)(proposal)) {
        const variant = await tx.productVariant.findUniqueOrThrow({ where: { id: replacement.variantId }, select: { sku: true } });
        const quantity = (0, decimal_1.toDecimal)(replacement.quantity);
        // The price the customer said yes to, even if the shop changed it since.
        const unitPrice = (0, decimal_1.toDecimal)(replacement.unitPrice);
        const item = await tx.salesOrderItem.create({
            data: {
                salesOrderId: orderId,
                productId: replacement.productId,
                variantId: replacement.variantId,
                productNameSnapshot: replacement.name,
                variantNameSnapshot: replacement.variantName ?? replacement.name,
                skuSnapshot: variant.sku,
                quantity,
                unitPrice,
                lineTotal: quantity.mul(unitPrice),
            },
        });
        keptLines.push(recomputeLine(item, quantity));
    }
    const totals = sumLines(keptLines);
    const settledProposal = {
        ...proposal,
        state: "ACCEPTED",
    };
    let deliveryAddress = (0, partialFulfilment_1.withPartialFulfilment)(claimed.deliveryAddress, settledProposal);
    const acceptedPayment = buildAcceptedPaymentBlock(claimed.deliveryAddress, settledProposal, proposal.customerPayment);
    if (acceptedPayment) {
        deliveryAddress = (0, partialFulfilment_1.withPaymentBlock)(deliveryAddress, acceptedPayment);
    }
    await tx.salesOrder.update({
        where: { id: orderId },
        data: {
            subtotal: totals.subtotal.plus((0, photoItems_1.acceptedPhotoTotal)(claimed.photoItems)),
            taxTotal: totals.taxTotal,
            discountTotal: totals.discountTotal,
            total: totals.total.plus((0, photoItems_1.acceptedPhotoTotal)(claimed.photoItems)),
            deliveryAddress: (0, json_1.toNullableJsonValue)(deliveryAddress),
        },
    });
}
/**
 * The customer said yes — which parks the order for the SHOP, and commits nothing.
 *
 * This used to confirm the order and deduct stock outright. It no longer does, because the shop
 * has to get the last word: minutes can pass while the customer decides, and a walk-in can buy
 * the very stock the proposal promised in the meantime. So this records `CUSTOMER_ACCEPTED`,
 * leaves the order PENDING with its items untouched, and tells the shop it can now confirm.
 * `confirmSalesOrder` is what applies the revision and moves stock, so there is exactly one code
 * path where a revised order becomes real — and it is the shop's own Confirm action.
 *
 * `revisedPayment` is stashed on the proposal rather than applied, for the same reason: the bill
 * only becomes fact when the shop confirms.
 */
async function acceptPartialFulfilment(organizationId, orderId, revisedPayment, 
/** `replacementIds`: the items (by the id of what they replace) the customer takes instead. */
options = {}) {
    const order = await getSalesOrderById(organizationId, orderId);
    const proposal = (0, partialFulfilment_1.parsePartialFulfilment)(order.deliveryAddress);
    if (!proposal || proposal.state !== "AWAITING_CUSTOMER") {
        throw ApiError_1.ApiError.conflict("This order is not waiting for a customer response");
    }
    const replacements = proposal.replacements.map((replacement) => ({
        ...replacement,
        accepted: options.replacementIds?.includes(replacement.itemId) ?? false,
    }));
    const taken = replacements.filter((replacement) => replacement.accepted);
    const nothingKept = proposal.removedItems.length === order.items.length && (0, photoItems_1.acceptedPhotoTotal)(order.photoItems) === 0;
    if (nothingKept && taken.length === 0) {
        throw ApiError_1.ApiError.badRequest("Nothing is left in this order. It can only be cancelled");
    }
    const proposedTotal = roundMoney(taken.reduce((sum, replacement) => sum + replacement.lineTotal, proposal.proposedTotal));
    const acceptedProposal = {
        ...proposal,
        replacements,
        proposedTotal,
        proposedAmountPayable: computeProposedAmountPayable((0, orderPayment_1.parseOrderPayment)(order.deliveryAddress), proposedTotal),
        state: "CUSTOMER_ACCEPTED",
        respondedAt: new Date().toISOString(),
        customerPayment: revisedPayment ?? null,
    };
    // Same atomic compare-and-swap every other transition in this file uses: a concurrent
    // confirm/reject/cancel that lands first must win rather than be overwritten by a late yes.
    const { count } = await prisma_1.prisma.salesOrder.updateMany({
        where: { id: orderId, organizationId, status: { in: EDITABLE_ORDER_STATUSES }, updatedAt: order.updatedAt },
        data: {
            deliveryAddress: (0, json_1.toNullableJsonValue)((0, partialFulfilment_1.withPartialFulfilment)(order.deliveryAddress, acceptedProposal)),
            // The clock is the shop's again, so the order-confirmation sweep's normal SLA applies from
            // here rather than the proposal's own (now spent) customer window.
            confirmationDeadlineAt: proposal.shopTimeLeftMs != null
                ? (0, photoItems_1.resumedShopDeadline)(proposal.shopTimeLeftMs)
                : new Date(Date.now() + PARTIAL_SHOP_CONFIRM_WINDOW_MS),
        },
    });
    if (count === 0) {
        throw ApiError_1.ApiError.conflict("This order has just changed. It may already be confirmed or cancelled");
    }
    const accepted = await getSalesOrderById(organizationId, orderId);
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        organizationId,
        action: client_1.AuditAction.ORDER_PARTIAL_ACCEPT,
        entityType: "SalesOrder",
        entityId: orderId,
        before: order,
        after: accepted,
        meta: {
            source: "marketplace_bridge",
            note: "Customer accepted the revised order — awaiting the shop's confirmation",
            agreedInAdvance: options.agreedInAdvance ?? false,
        },
    });
    if (options.agreedInAdvance) {
        // No time passed since the shop said what it has, so its proposal is its confirmation.
        const confirmed = await confirmAsProposer(organizationId, orderId);
        if (confirmed)
            return confirmed;
    }
    void notifyStaffOfPartialResponse(organizationId, accepted, "ACCEPTED");
    if (accepted.externalOrderId) {
        void (0, order_event_webhook_service_1.notifyOrderEvent)({
            externalOrderId: accepted.externalOrderId,
            status: accepted.status,
            eventType: "PARTIAL_ACCEPTED",
            partialFulfilment: (0, partialFulfilment_1.parsePartialFulfilment)(accepted.deliveryAddress),
        });
    }
    return accepted;
}
/** Null when it can't be confirmed right now (stock sold meanwhile): the shop is then asked as usual. */
async function confirmAsProposer(organizationId, orderId) {
    try {
        const proposed = await prisma_1.prisma.auditLog.findFirst({
            where: { entityType: "SalesOrder", entityId: orderId, action: client_1.AuditAction.ORDER_PARTIAL_PROPOSE },
            orderBy: { createdAt: "desc" },
            select: { actorUserId: true },
        });
        return proposed?.actorUserId ? await confirmSalesOrder(organizationId, orderId, proposed.actorUserId) : null;
    }
    catch (error) {
        console.warn(`[sales-orders] Could not confirm order ${orderId} right after its customer's advance yes`, error);
        return null;
    }
}
/**
 * The customer said no, or never answered. Shared by the bridge's decline path and the sweep's
 * expiry path — the only differences are the recorded state, the reason and who gets told.
 *
 * Routes through the existing `cancelSalesOrder` rather than duplicating its logic. Nothing was
 * ever deducted for a PENDING order, so that path correctly performs no stock reversal; it also
 * fires no webhook of its own for a null actor (it assumes NearCart already knows), which is why
 * the explicit `notifyOrderEvent` below is not optional — the expiry case in particular is
 * something only this backend can know about.
 */
async function closePartialFulfilment(organizationId, orderId, outcome) {
    const order = await getSalesOrderById(organizationId, orderId);
    const proposal = (0, partialFulfilment_1.parsePartialFulfilment)(order.deliveryAddress);
    if (!proposal || proposal.state !== "AWAITING_CUSTOMER") {
        throw ApiError_1.ApiError.conflict("This order is not waiting for a customer response");
    }
    const reason = outcome === "DECLINED" ? PARTIAL_DECLINE_REASON : PARTIAL_EXPIRY_REASON;
    const closedProposal = {
        ...proposal,
        state: outcome,
        respondedAt: new Date().toISOString(),
    };
    const { count } = await prisma_1.prisma.salesOrder.updateMany({
        where: { id: orderId, organizationId, status: { in: EDITABLE_ORDER_STATUSES } },
        data: {
            deliveryAddress: (0, json_1.toNullableJsonValue)((0, partialFulfilment_1.withPartialFulfilment)(order.deliveryAddress, closedProposal)),
            // `cancelSalesOrder` has no reason parameter (unlike reject) — recording it here, on the
            // same row, is what makes a cancelled order self-explaining in the Partner app.
            rejectionReason: reason,
        },
    });
    if (count === 0) {
        throw ApiError_1.ApiError.conflict("This order has just changed. It may already be confirmed or cancelled");
    }
    const cancelled = await cancelSalesOrder(organizationId, orderId, null);
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        organizationId,
        action: outcome === "DECLINED" ? client_1.AuditAction.ORDER_PARTIAL_DECLINE : client_1.AuditAction.ORDER_PARTIAL_EXPIRE,
        entityType: "SalesOrder",
        entityId: orderId,
        meta: { source: "marketplace_bridge", reason },
    });
    await notifyStaffOfPartialResponse(organizationId, cancelled, outcome);
    if (cancelled.externalOrderId) {
        void (0, order_event_webhook_service_1.notifyOrderEvent)({
            externalOrderId: cancelled.externalOrderId,
            status: cancelled.status,
            eventType: outcome === "DECLINED" ? "PARTIAL_DECLINED" : "PARTIAL_EXPIRED",
            partialFulfilment: closedProposal,
        });
    }
    return cancelled;
}
/** The customer refused the revised order — cancel it. */
async function declinePartialFulfilment(organizationId, orderId) {
    return closePartialFulfilment(organizationId, orderId, "DECLINED");
}
/**
 * The customer never answered within `PARTIAL_FULFILMENT_TIMEOUT_MINUTES` — cancel it. Called
 * only from the order-confirmation sweep (jobs/order-confirmation-sweep.ts); a proposal must not
 * be able to hang an order forever.
 */
async function expirePartialFulfilment(organizationId, orderId) {
    const order = await getSalesOrderById(organizationId, orderId);
    const proposal = (0, partialFulfilment_1.parsePartialFulfilment)(order.deliveryAddress);
    // "If something is missing, send the rest": the customer was only asked because the shop offered
    // something else. No answer means no to that, not to the whole order (NearCart applies the same
    // rule of one half to a proposal without replacements).
    if (proposal?.state === "AWAITING_CUSTOMER" &&
        proposal.replacements.length > 0 &&
        (0, orderWishes_1.parseOrderWishes)(order.deliveryAddress)?.ifMissing === "SEND_REST" &&
        proposal.proposedTotal > 0 &&
        proposal.proposedTotal * 2 >= proposal.originalTotal) {
        return acceptPartialFulfilment(organizationId, orderId, null, { agreedInAdvance: true });
    }
    return closePartialFulfilment(organizationId, orderId, "EXPIRED");
}
