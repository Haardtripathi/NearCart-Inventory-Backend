"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.payShop = payShop;
exports.answerRefund = answerRefund;
exports.answerGoodsPayment = answerGoodsPayment;
exports.giveRefund = giveRefund;
exports.allowPayAfterDelivery = allowPayAfterDelivery;
exports.listGoodsPayments = listGoodsPayments;
exports.goodsPaymentViews = goodsPaymentViews;
exports.sweepGoodsPayments = sweepGoodsPayments;
/**
 * The driver pays the shop, the shop answers, and money comes back when an order does not reach the
 * customer. Every change is one guarded UPDATE that names the state it expects, so two taps, two
 * staff phones or a repeated call after a lost reply change nothing the second time.
 */
const node_crypto_1 = require("node:crypto");
const client_1 = require("@prisma/client");
const env_1 = require("../../config/env");
const prisma_1 = require("../../config/prisma");
const ApiError_1 = require("../../utils/ApiError");
const decimal_1 = require("../../utils/decimal");
const driverAssignment_1 = require("../../utils/driverAssignment");
const json_1 = require("../../utils/json");
const pagination_1 = require("../../utils/pagination");
const audit_service_1 = require("../audit/audit.service");
const dispatch_service_1 = require("../dispatch/dispatch.service");
const driver_orders_service_1 = require("../driver-orders/driver-orders.service");
const sales_orders_service_1 = require("../sales-orders/sales-orders.service");
const goods_payments_ledger_1 = require("./goods-payments.ledger");
const goods_payments_messages_1 = require("./goods-payments.messages");
const goods_payments_rules_1 = require("./goods-payments.rules");
const shopTitle_1 = require("../../utils/shopTitle");
const TRANSACTION = { maxWait: 10_000, timeout: 20_000 };
const ANSWER_WAIT_MS = 24 * 60 * 60_000;
const conflict = (code, message, extra = {}) => ApiError_1.ApiError.conflict(message, { code, ...extra });
const numbers = (orders) => orders.map((order) => `#${order.orderNumber}`).join(", ");
/** What this driver may pay for the order right now; null = nothing. */
function amountToPay(order, payment) {
    if (payment?.refundStatus)
        return null;
    if (payment?.status === client_1.GoodsPaymentStatus.DUE)
        return (0, decimal_1.toDecimal)(payment.amount);
    const withDriver = order.status === client_1.SalesOrderStatus.READY ||
        order.status === client_1.SalesOrderStatus.OUT_FOR_DELIVERY ||
        order.status === client_1.SalesOrderStatus.DELIVERED;
    if (!withDriver || (order.status === client_1.SalesOrderStatus.READY && order.goodsPaymentMode !== client_1.GoodsPaymentMode.AT_PICKUP))
        return null;
    // The shop said "not received": the driver can pay again, also after leaving with the goods.
    if (payment?.status === client_1.GoodsPaymentStatus.NOT_RECEIVED)
        return (0, goods_payments_rules_1.goodsAmountOf)(order);
    return !payment && order.status === client_1.SalesOrderStatus.READY && env_1.env.DRIVER_GOODS_PAYMENT_ENABLED ? (0, goods_payments_rules_1.goodsAmountOf)(order) : null;
}
async function assertAccepted(orders) {
    const waiting = orders.filter((order) => order.status === client_1.SalesOrderStatus.READY);
    const [accepted, trips] = await Promise.all([(0, driver_orders_service_1.resolveDriverAcceptance)(waiting), (0, driver_orders_service_1.findAcceptedTripIds)(waiting)]);
    if (waiting.some((order) => !accepted.get(order.id) && !(order.deliveryTripId && trips.has(order.deliveryTripId)))) {
        throw conflict("NOT_ACCEPTED", "Accept this delivery before you pay the shop");
    }
}
/** `POST /driver/orders/goods-payments`: "I paid the shop", for all orders of one shop in one go. */
async function payShop(driverId, input) {
    const orderIds = [...new Set(input.orderIds)];
    const include = { goodsPayments: true, branch: { select: shopTitle_1.shopTitleSelect } };
    const mine = { id: { in: orderIds }, assignedDriverId: driverId };
    const found = await prisma_1.prisma.salesOrder.findMany({ where: mine, include });
    if (found.length !== orderIds.length)
        throw ApiError_1.ApiError.notFound("Order not found or not assigned to you");
    if (new Set(found.map((order) => order.branchId)).size > 1) {
        throw ApiError_1.ApiError.badRequest("Pay one shop at a time", { code: "DIFFERENT_SHOPS" });
    }
    await assertAccepted(found);
    const { orders, paid, total } = await prisma_1.prisma.$transaction(async (tx) => {
        // A write first: from here on nobody can cancel, reassign or pay these orders until we are done.
        const { count } = await tx.salesOrder.updateMany({ where: mine, data: { assignedDriverId: driverId } });
        if (count !== orderIds.length)
            throw ApiError_1.ApiError.notFound("Order not found or not assigned to you");
        const orders = await tx.salesOrder.findMany({ where: mine, include, orderBy: { orderNumber: "asc" } });
        const open = [];
        for (const order of orders) {
            const payment = (0, goods_payments_rules_1.currentGoodsPayment)(order, order.goodsPayments);
            if ((0, goods_payments_rules_1.isGoodsPaid)(payment) && !payment?.refundStatus)
                continue;
            const amount = amountToPay(order, payment);
            if (!amount)
                throw conflict("NOTHING_TO_PAY", `There is nothing to pay for order #${order.orderNumber} now. Refresh the order.`);
            open.push({ order, payment, amount });
        }
        const total = open.reduce((sum, entry) => sum.plus(entry.amount), (0, decimal_1.toDecimal)(0));
        // Everything paid already: the app is repeating a call whose answer got lost.
        if (open.length === 0)
            return { orders, paid: [], total };
        if (!total.equals((0, decimal_1.toDecimal)(input.amount))) {
            throw conflict("GOODS_AMOUNT_CHANGED", `The amount changed. Pay the shop ${(0, goods_payments_rules_1.rupees)(total)}.`, { amount: total.toNumber() });
        }
        const batch = { batchId: (0, node_crypto_1.randomUUID)(), batchAmount: total, batchOrders: open.length };
        const paid = [];
        for (const { order, payment, amount } of open) {
            const now = new Date();
            const data = {
                ...batch, amount, method: input.method, status: client_1.GoodsPaymentStatus.PAID, paidAt: now,
                answeredAt: null, answeredById: null, resolution: null,
            };
            const row = payment
                ? await tx.goodsPayment.update({ where: { id: payment.id }, data })
                : await tx.goodsPayment.create({
                    data: {
                        ...data, salesOrderId: order.id, organizationId: order.organizationId, branchId: order.branchId,
                        driverId, assignmentKey: (0, driverAssignment_1.driverAssignmentKey)(order.assignedAt),
                    },
                });
            await (0, goods_payments_ledger_1.addGoodsPaymentEvent)(tx, row, { type: "PAID", side: client_1.GoodsPaymentSide.DRIVER, actorId: driverId, note: input.method });
            await (0, audit_service_1.createAuditLog)(tx, {
                organizationId: order.organizationId, action: client_1.AuditAction.UPDATE, entityType: "SalesOrder", entityId: order.id,
                meta: { event: "GOODS_PAID", driverId, paymentId: row.id, amount: amount.toString(), method: input.method },
            });
            paid.push(row);
        }
        return { orders: await tx.salesOrder.findMany({ where: mine, include, orderBy: { orderNumber: "asc" } }), paid, total };
    }, TRANSACTION);
    if (paid.length > 0) {
        const driver = await prisma_1.prisma.driver.findUnique({ where: { id: driverId }, select: { fullName: true } });
        const name = driver?.fullName ?? "the driver";
        const paidOrders = orders.filter((order) => paid.some((payment) => payment.salesOrderId === order.id));
        (0, goods_payments_messages_1.tellShop)(paid[0], "GOODS_PAID", `Did you get ${(0, goods_payments_rules_1.rupees)(total)} from ${name}?`, `${paidOrders.length > 1 ? "Orders" : "Order"} ${numbers(paidOrders)}, ${input.method === "UPI" ? "by UPI" : "in cash"}. Tap to answer.`);
    }
    const settled = orders.map((order) => ({ order, view: (0, goods_payments_rules_1.goodsPaymentView)(order, order.goodsPayments) }));
    return {
        amount: settled.reduce((sum, { view }) => sum.plus(view?.amount ?? 0), (0, decimal_1.toDecimal)(0)).toNumber(),
        method: settled[0]?.view?.method ?? input.method,
        orders: settled.map(({ order, view }) => ({ id: order.id, orderNumber: order.orderNumber, goodsPayment: view })),
    };
}
/** `POST /driver/orders/goods-payments/refund-answer`: did the shop give the money back? */
async function answerRefund(driverId, input) {
    const orderIds = [...new Set(input.orderIds)];
    const refunds = await prisma_1.prisma.goodsPayment.findMany({
        where: { driverId, salesOrderId: { in: orderIds }, refundStatus: { not: null } },
    });
    if (orderIds.some((id) => !refunds.some((refund) => refund.salesOrderId === id))) {
        throw conflict("NO_REFUND_DUE", "No money has to come back for this order");
    }
    const answered = await prisma_1.prisma.$transaction(async (tx) => {
        const changed = [];
        for (const refund of refunds) {
            const { count } = await tx.goodsPayment.updateMany({
                where: {
                    id: refund.id,
                    refundStatus: { in: input.received ? goods_payments_rules_1.OPEN_REFUND_STATUSES : [client_1.GoodsRefundStatus.DUE, client_1.GoodsRefundStatus.GIVEN] },
                },
                data: input.received
                    ? { refundStatus: client_1.GoodsRefundStatus.RECEIVED, refundAnsweredAt: new Date(), disputeReason: null, disputedAt: null }
                    : {
                        refundStatus: client_1.GoodsRefundStatus.DISPUTED, refundAnsweredAt: new Date(),
                        disputeReason: client_1.GoodsDisputeReason.REFUND_DISPUTED, disputedAt: refund.disputedAt ?? new Date(),
                    },
            });
            if (count === 0)
                continue;
            changed.push(refund.id);
            await (0, goods_payments_ledger_1.addGoodsPaymentEvent)(tx, refund, {
                type: input.received ? "REFUND_RECEIVED" : "REFUND_NOT_RECEIVED", side: client_1.GoodsPaymentSide.DRIVER, actorId: driverId,
            });
            await (0, audit_service_1.createAuditLog)(tx, {
                organizationId: refund.organizationId, action: client_1.AuditAction.UPDATE, entityType: "SalesOrder", entityId: refund.salesOrderId,
                meta: { event: input.received ? "GOODS_REFUND_RECEIVED" : "GOODS_REFUND_DISPUTED", driverId, paymentId: refund.id },
            });
        }
        if (changed.length === 0 && !input.received) {
            const disputed = await tx.goodsPayment.count({ where: { id: { in: refunds.map(({ id }) => id) }, refundStatus: client_1.GoodsRefundStatus.DISPUTED } });
            if (disputed === 0)
                throw conflict("REFUND_ALREADY_RECEIVED", "You already said that you got this money back");
        }
        return changed;
    }, TRANSACTION);
    if (!input.received && answered.length > 0) {
        const rows = await prisma_1.prisma.goodsPayment.findMany({ where: { id: { in: answered } }, include: goods_payments_ledger_1.paymentPeople });
        for (const row of rows) {
            const text = `Order #${row.salesOrder.orderNumber}: ${row.driver.fullName} did not get ${(0, goods_payments_rules_1.rupees)(row.amount)} back from ${(0, shopTitle_1.shopTitle)(row.branch)}.`;
            (0, goods_payments_messages_1.tellShop)(row, "GOODS_REFUND_DISPUTED", `${row.driver.fullName} did not get ${(0, goods_payments_rules_1.rupees)(row.amount)} back`, `Order #${row.salesOrder.orderNumber}. NearCart will check it with you.`);
            (0, goods_payments_messages_1.tellAdmins)(row, "Money was not given back", text);
        }
    }
}
/** The payment a shop action means: the named one, else the current driver's, else the only one. */
async function pickPayment(actor, paymentId, about) {
    const order = await prisma_1.prisma.salesOrder.findFirst({
        where: { id: actor.orderId, organizationId: actor.organizationId },
        include: { goodsPayments: true },
    });
    if (!order)
        throw ApiError_1.ApiError.notFound("Sales order not found");
    if (paymentId) {
        const named = order.goodsPayments.find((payment) => payment.id === paymentId);
        if (!named)
            throw ApiError_1.ApiError.notFound("Payment not found");
        return named;
    }
    if (about === "ANSWER" && order.assignedDriverId)
        return (0, goods_payments_rules_1.currentGoodsPayment)(order, order.goodsPayments);
    const refunds = order.goodsPayments.filter((payment) => payment.refundStatus);
    const open = refunds.filter((payment) => payment.refundStatus !== client_1.GoodsRefundStatus.RECEIVED);
    const choices = about === "ANSWER" ? order.goodsPayments : open.length > 0 ? open : refunds.slice(-1);
    if (choices.length > 1)
        throw conflict("CHOOSE_PAYMENT", "More than one driver paid for this order. Open it from the money list.");
    return choices[0] ?? null;
}
/**
 * `POST /sales-orders/:id/goods-payment/answer`. Counts for everything paid with that handover. Money
 * a driver owes since delivery can be answered with "received" before the driver taps anything: only
 * the shop loses if that is wrong.
 */
async function answerGoodsPayment(actor, input) {
    const target = await pickPayment(actor, input.paymentId, "ANSWER");
    if (!target || (target.status === client_1.GoodsPaymentStatus.DUE && !input.received))
        throw conflict("GOODS_NOT_PAID", "The driver has not paid yet");
    const batch = target.batchId && target.status !== client_1.GoodsPaymentStatus.DUE ? await prisma_1.prisma.goodsPayment.findMany({ where: { batchId: target.batchId } }) : [target];
    const changed = await prisma_1.prisma.$transaction(async (tx) => {
        const changed = [];
        for (const { id } of batch) {
            const now = new Date();
            const { count } = await tx.goodsPayment.updateMany({
                where: input.received
                    ? { id, status: { not: client_1.GoodsPaymentStatus.RECEIVED } }
                    : {
                        id, status: client_1.GoodsPaymentStatus.PAID,
                        OR: [{ refundStatus: null }, { refundStatus: { in: [client_1.GoodsRefundStatus.DUE, client_1.GoodsRefundStatus.DISPUTED] } }],
                    },
                data: {
                    status: input.received ? client_1.GoodsPaymentStatus.RECEIVED : client_1.GoodsPaymentStatus.NOT_RECEIVED,
                    answeredAt: now, answeredById: actor.userId,
                },
            });
            if (count === 0)
                continue;
            const payment = await tx.goodsPayment.findUniqueOrThrow({ where: { id }, include: { salesOrder: true } });
            const type = input.received ? "RECEIVED" : "NOT_RECEIVED";
            await (0, goods_payments_ledger_1.addGoodsPaymentEvent)(tx, payment, { type, side: client_1.GoodsPaymentSide.SHOP, actorId: actor.userId });
            await (0, audit_service_1.createAuditLog)(tx, {
                organizationId: actor.organizationId, actorUserId: actor.userId, action: client_1.AuditAction.UPDATE,
                entityType: "SalesOrder", entityId: payment.salesOrderId,
                meta: { event: `GOODS_${type}`, paymentId: id, driverId: payment.driverId, amount: payment.amount.toString() },
            });
            if (input.received) {
                // The "no" is taken back: nothing left to check, and an open refund is the shop's again.
                const checked = payment.disputeReason === client_1.GoodsDisputeReason.NOT_RECEIVED || payment.disputeReason === client_1.GoodsDisputeReason.NO_ANSWER;
                const refundAgain = (checked && payment.refundStatus === client_1.GoodsRefundStatus.DISPUTED) || (payment.refundReason !== null && payment.refundStatus === null);
                await tx.goodsPayment.update({
                    where: { id },
                    data: {
                        paidAt: payment.paidAt ?? now,
                        ...(checked ? { disputeReason: null, disputedAt: null } : {}),
                        ...(refundAgain ? { refundStatus: client_1.GoodsRefundStatus.DUE, refundDueAt: now } : {}),
                    },
                });
            }
            else if (payment.refundStatus || payment.salesOrder.status !== client_1.SalesOrderStatus.READY) {
                // The goods are gone (or the order is over): the driver can't just pay again at the counter.
                await tx.goodsPayment.update({
                    where: { id },
                    data: {
                        disputeReason: client_1.GoodsDisputeReason.NOT_RECEIVED, disputedAt: payment.disputedAt ?? now,
                        ...(payment.refundStatus ? { refundStatus: client_1.GoodsRefundStatus.DISPUTED } : {}),
                    },
                });
                await (0, goods_payments_ledger_1.addGoodsPaymentEvent)(tx, payment, { type: "SENT_TO_ADMIN", side: client_1.GoodsPaymentSide.SYSTEM });
                payment.disputedAt = now;
            }
            changed.push(payment);
        }
        if (changed.length === 0) {
            const current = await tx.goodsPayment.findUniqueOrThrow({ where: { id: target.id } });
            if (!input.received && current.status === client_1.GoodsPaymentStatus.RECEIVED) {
                throw conflict("GOODS_ALREADY_RECEIVED", "Your shop already said that it got this money. Ask NearCart if that is wrong.");
            }
        }
        return changed;
    }, TRANSACTION);
    if (changed.length === 0)
        return;
    const total = (0, goods_payments_rules_1.rupees)(changed.reduce((sum, payment) => sum.plus(payment.amount), (0, decimal_1.toDecimal)(0)));
    const branch = await prisma_1.prisma.branch.findUnique({ where: { id: target.branchId }, select: { name: true } });
    const shop = branch?.name ?? "The shop";
    const checked = changed.find((payment) => payment.disputedAt);
    if (input.received) {
        (0, goods_payments_messages_1.tellDriver)(target, "GOODS_RECEIVED", `${shop} got ${total}`, "You can take the order now.");
    }
    else {
        (0, goods_payments_messages_1.tellDriver)(target, "GOODS_NOT_RECEIVED", `${shop} says it did not get ${total}`, checked ? "NearCart will check this with you and the shop." : "Pay the shop, then tap Paid again.");
        if (checked)
            (0, goods_payments_messages_1.tellAdmins)(checked, "Money between a driver and a shop", `${shop} says it did not get ${total} for order ${numbers(changed.map(({ salesOrder }) => salesOrder))}.`);
    }
}
/** `POST /sales-orders/:id/goods-payment/refund-given`. */
async function giveRefund(actor, input) {
    const target = await pickPayment(actor, input.paymentId, "REFUND");
    if (!target?.refundStatus)
        throw conflict("NO_REFUND_DUE", "No money has to go back for this order");
    const given = await prisma_1.prisma.$transaction(async (tx) => {
        const now = new Date();
        const { count } = await tx.goodsPayment.updateMany({
            where: { id: target.id, refundStatus: { in: [client_1.GoodsRefundStatus.DUE, client_1.GoodsRefundStatus.DISPUTED] } },
            data: { refundStatus: client_1.GoodsRefundStatus.GIVEN, refundGivenAt: now, refundGivenById: actor.userId },
        });
        if (count === 0)
            return null;
        const payment = await tx.goodsPayment.findUniqueOrThrow({ where: { id: target.id }, include: goods_payments_ledger_1.paymentPeople });
        await tx.goodsPayment.update({
            where: { id: payment.id },
            data: {
                // A shop that gives the money back did get it.
                ...(payment.status === client_1.GoodsPaymentStatus.RECEIVED
                    ? {}
                    : { status: client_1.GoodsPaymentStatus.RECEIVED, answeredAt: now, answeredById: actor.userId }),
                // Only the driver's own "I did not get it back" stays open until the driver or NearCart ends it.
                ...(payment.disputeReason === client_1.GoodsDisputeReason.REFUND_DISPUTED ? {} : { disputeReason: null, disputedAt: null }),
            },
        });
        await (0, goods_payments_ledger_1.addGoodsPaymentEvent)(tx, payment, { type: "REFUND_GIVEN", side: client_1.GoodsPaymentSide.SHOP, actorId: actor.userId });
        await (0, audit_service_1.createAuditLog)(tx, {
            organizationId: actor.organizationId, actorUserId: actor.userId, action: client_1.AuditAction.UPDATE,
            entityType: "SalesOrder", entityId: payment.salesOrderId,
            meta: { event: "GOODS_REFUND_GIVEN", paymentId: payment.id, driverId: payment.driverId, amount: payment.amount.toString() },
        });
        return payment;
    }, TRANSACTION);
    if (given) {
        (0, goods_payments_messages_1.tellDriver)(given, "GOODS_REFUND_GIVEN", `Did you get ${(0, goods_payments_rules_1.rupees)(given.amount)} back from ${(0, shopTitle_1.shopTitle)(given.branch)}?`, `For order #${given.salesOrder.orderNumber}. Tap to answer.`);
    }
}
/** Drivers who turned this order down only because they had too little cash. */
async function cashDecliners(orderId) {
    const rows = await prisma_1.prisma.auditLog.findMany({
        where: { action: client_1.AuditAction.ORDER_DRIVER_DECLINE, entityType: "SalesOrder", entityId: orderId },
        select: { meta: true },
    });
    return rows.flatMap(({ meta }) => {
        const value = (typeof meta === "string" ? JSON.parse(meta) : meta);
        return value?.reason === goods_payments_rules_1.NOT_ENOUGH_CASH && value.driverId ? [value.driverId] : [];
    });
}
/** `POST /sales-orders/:id/goods-payment/allow-after-delivery`: the shop trusts the driver with the goods. */
async function allowPayAfterDelivery(actor) {
    const order = await (0, sales_orders_service_1.getSalesOrderById)(actor.organizationId, actor.orderId);
    if (order.goodsPaymentMode === client_1.GoodsPaymentMode.AFTER_DELIVERY)
        return;
    const applies = env_1.env.DRIVER_GOODS_PAYMENT_ENABLED &&
        (0, goods_payments_rules_1.canPayAtPickup)(order) &&
        (order.goodsPaymentMode === client_1.GoodsPaymentMode.AT_PICKUP || (!order.goodsPaymentMode && !order.assignedDriverId));
    if (!applies)
        throw conflict("NOTHING_TO_PAY", "The driver has nothing to pay for this order");
    if (order.status !== client_1.SalesOrderStatus.READY)
        throw conflict("GOODS_ALREADY_PAID", "This order is no longer waiting for its driver");
    // They can take it now, so they may be asked again.
    const again = order.assignedDriverId ? [] : await cashDecliners(order.id);
    await prisma_1.prisma.$transaction(async (tx) => {
        const { count } = await tx.salesOrder.updateMany({
            where: {
                id: order.id, organizationId: actor.organizationId, status: client_1.SalesOrderStatus.READY,
                assignedDriverId: order.assignedDriverId, assignedAt: order.assignedAt, goodsPaymentMode: order.goodsPaymentMode,
            },
            data: {
                goodsPaymentMode: client_1.GoodsPaymentMode.AFTER_DELIVERY,
                ...(again.length > 0
                    ? { declinedByDriverIds: (0, json_1.toNullableJsonValue)((0, sales_orders_service_1.parseDeclinedDriverIds)(order.declinedByDriverIds).filter((id) => !again.includes(id))) }
                    : {}),
            },
        });
        if (count === 0)
            throw ApiError_1.ApiError.conflict("This order just changed. Open it again.");
        const payments = await tx.goodsPayment.findMany({ where: { salesOrderId: order.id } });
        if ((0, goods_payments_rules_1.isGoodsPaid)((0, goods_payments_rules_1.currentGoodsPayment)(order, payments)))
            throw conflict("GOODS_ALREADY_PAID", "The driver has already paid for this order");
        await (0, audit_service_1.createAuditLog)(tx, {
            organizationId: actor.organizationId, actorUserId: actor.userId, action: client_1.AuditAction.UPDATE,
            entityType: "SalesOrder", entityId: order.id, meta: { event: "GOODS_PAY_AFTER_DELIVERY", amount: (0, goods_payments_rules_1.goodsAmountOf)(order).toString() },
        });
    }, TRANSACTION);
    if (order.assignedDriverId) {
        const branch = await prisma_1.prisma.branch.findUniqueOrThrow({ where: { id: order.branchId }, select: shopTitle_1.shopTitleSelect });
        (0, goods_payments_messages_1.tellDriver)({ salesOrderId: order.id, driverId: order.assignedDriverId }, "GOODS_PAY_LATER", "Pay the shop after delivery", `${(0, shopTitle_1.shopTitle)(branch)} lets you take order #${order.orderNumber} now. Pay ${(0, goods_payments_rules_1.rupees)((0, goods_payments_rules_1.goodsAmountOf)(order))} after you delivered it.`);
    }
    else if (order.driverDispatchMode !== client_1.DriverDispatchMode.OWN_DRIVER) {
        await (0, dispatch_service_1.runDispatch)("pay-after-delivery", { orderIds: [order.id] });
    }
}
const listInclude = { ...goods_payments_ledger_1.paymentPeople, salesOrder: { select: { id: true, orderNumber: true, status: true, goodsPaymentMode: true } } };
/** What the shop should do about a payment. */
function shopTodo(row) {
    if (row.refundStatus) {
        if (row.refundStatus === client_1.GoodsRefundStatus.DUE)
            return "GIVE_BACK";
        return row.refundStatus === client_1.GoodsRefundStatus.GIVEN ? "WAIT_FOR_DRIVER" : null;
    }
    if (row.status === client_1.GoodsPaymentStatus.PAID)
        return "ANSWER";
    if (row.status === client_1.GoodsPaymentStatus.DUE)
        return "WAIT_FOR_DRIVER";
    return row.status === client_1.GoodsPaymentStatus.NOT_RECEIVED && !row.disputedAt && !row.resolution ? "WAIT_FOR_DRIVER" : null;
}
/** `GET /goods-payments`: the shop's money with drivers. */
async function listGoodsPayments(organizationId, query) {
    const { page, limit, skip } = (0, pagination_1.getPagination)(query.page, query.limit);
    const scope = {
        organizationId,
        ...(query.branchId ? { branchId: Array.isArray(query.branchId) ? { in: query.branchId } : query.branchId } : {}),
    };
    const waitingForAnswer = { refundStatus: null, status: client_1.GoodsPaymentStatus.PAID };
    const owedAfterDelivery = { refundStatus: null, status: client_1.GoodsPaymentStatus.DUE };
    const refundsToGive = { refundStatus: client_1.GoodsRefundStatus.DUE };
    const where = query.state === "all"
        ? scope
        : {
            ...scope,
            OR: [
                waitingForAnswer,
                owedAfterDelivery,
                { refundStatus: { in: goods_payments_rules_1.OPEN_REFUND_STATUSES } },
                { disputedAt: { not: null } },
                { refundStatus: null, status: client_1.GoodsPaymentStatus.NOT_RECEIVED, resolution: null },
            ],
        };
    // Added up here, not by SQLite: it would add decimals as floating point numbers.
    const total = async (filter) => {
        const rows = await prisma_1.prisma.goodsPayment.findMany({ where: { ...scope, ...filter }, select: { amount: true } });
        return rows.reduce((sum, row) => sum.plus(row.amount), (0, decimal_1.toDecimal)(0)).toNumber();
    };
    const [rows, totalItems, waiting, owed, refunds] = await Promise.all([
        prisma_1.prisma.goodsPayment.findMany({ where, include: listInclude, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip, take: limit }),
        prisma_1.prisma.goodsPayment.count({ where }),
        total(waitingForAnswer),
        total(owedAfterDelivery),
        total(refundsToGive),
    ]);
    return {
        items: rows.map((row) => ({
            id: row.id,
            order: { id: row.salesOrder.id, orderNumber: row.salesOrder.orderNumber, status: row.salesOrder.status },
            branch: row.branch,
            driver: row.driver,
            mode: row.salesOrder.goodsPaymentMode,
            ...(0, goods_payments_rules_1.paymentFields)(row),
            todo: shopTodo(row),
            withNearCart: row.disputedAt !== null,
            createdAt: row.createdAt.toISOString(),
        })),
        totals: { waitingForAnswer: waiting, owedAfterDelivery: owed, refundsToGive: refunds },
        pagination: (0, pagination_1.buildPagination)(page, limit, totalItems),
    };
}
/** `goodsPayment` for the shop's own order responses, which don't load the payments themselves. */
async function goodsPaymentViews(orders) {
    const ids = orders.filter((order) => order.goodsPaymentMode).map((order) => order.id);
    const payments = ids.length > 0 ? await prisma_1.prisma.goodsPayment.findMany({ where: { salesOrderId: { in: ids } } }) : [];
    return new Map(orders.map((order) => [order.id, (0, goods_payments_rules_1.goodsPaymentView)(order, payments)]));
}
// ───────────────────────────── the 24 hour check ─────────────────────────────
const SWEEP_LIMIT = 200;
/** Money nobody answered for within a day goes to NearCart. Runs from jobs/goods-payment-sweep.ts. */
async function sweepGoodsPayments(now = new Date()) {
    const before = new Date(now.getTime() - ANSWER_WAIT_MS);
    const checks = [
        { reason: client_1.GoodsDisputeReason.NO_ANSWER, where: { refundStatus: null, status: client_1.GoodsPaymentStatus.PAID, paidAt: { lte: before } } },
        { reason: client_1.GoodsDisputeReason.REFUND_NOT_GIVEN, where: { refundStatus: client_1.GoodsRefundStatus.DUE, refundDueAt: { lte: before } } },
        { reason: client_1.GoodsDisputeReason.REFUND_NO_ANSWER, where: { refundStatus: client_1.GoodsRefundStatus.GIVEN, refundGivenAt: { lte: before } } },
    ];
    let sentToAdmin = 0;
    for (const { reason, where } of checks) {
        const late = await prisma_1.prisma.goodsPayment.findMany({ where: { ...where, disputedAt: null }, take: SWEEP_LIMIT });
        for (const payment of late) {
            try {
                sentToAdmin += await prisma_1.prisma.$transaction(async (tx) => {
                    const { count } = await tx.goodsPayment.updateMany({
                        where: { ...where, id: payment.id, disputedAt: null },
                        data: { disputeReason: reason, disputedAt: now },
                    });
                    if (count === 1)
                        await (0, goods_payments_ledger_1.addGoodsPaymentEvent)(tx, payment, { type: "SENT_TO_ADMIN", side: client_1.GoodsPaymentSide.SYSTEM, note: reason });
                    return count;
                }, TRANSACTION);
            }
            catch (error) {
                console.warn(`[goods-payments] Failed to send payment ${payment.id} to NearCart`, error);
            }
        }
    }
    if (sentToAdmin > 0) {
        (0, goods_payments_messages_1.tellAdmins)(null, "Money between drivers and shops", `${sentToAdmin} payment${sentToAdmin === 1 ? " has" : "s have"} had no answer for a day.`);
    }
    return { sentToAdmin };
}
