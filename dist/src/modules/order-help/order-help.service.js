"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.CUSTOMER_REACT_MS = void 0;
exports.getCasePhotoReceipt = getCasePhotoReceipt;
exports.expireCasePhoto = expireCasePhoto;
exports.setCaseEvidenceHold = setCaseEvidenceHold;
exports.getOrderHelp = getOrderHelp;
exports.openOrderCase = openOrderCase;
exports.sendCustomerCaseMessage = sendCustomerCaseMessage;
exports.acceptCaseAnswer = acceptCaseAnswer;
exports.askAdmin = askAdmin;
exports.listCases = listCases;
exports.getCase = getCase;
exports.listCaseAgents = listCaseAgents;
exports.assignCase = assignCase;
exports.addPrivateCaseNote = addPrivateCaseNote;
exports.sendStaffCaseMessage = sendStaffCaseMessage;
exports.decideCase = decideCase;
exports.sweepOrderCases = sweepOrderCases;
/**
 * "Get help" with an order (owner's decisions 2026-12-19).
 *
 * - The server says what a customer can ask at this moment, and answers what it can from the order.
 *   Everything else becomes a case.
 * - The shop answers first. After 24 h without an answer, or when the customer isn't satisfied, the
 *   case goes to NearCart. Driver problems and missing deliveries go there straight away and the
 *   shop never sees them.
 * - The only solution is paying back directly, outside the app. NearCart moves no money: the app
 *   records the promise and the customer says whether the money came.
 * - Missing, wrong and damaged items can be reported for 48 h after delivery.
 */
const client_1 = require("@prisma/client");
const prisma_1 = require("../../config/prisma");
const env_1 = require("../../config/env");
const order_event_webhook_service_1 = require("../../services/order-event-webhook.service");
const push_notification_service_1 = require("../../services/push-notification.service");
const ApiError_1 = require("../../utils/ApiError");
const branchAccess_1 = require("../../utils/branchAccess");
const orderPayment_1 = require("../../utils/orderPayment");
const photoItems_1 = require("../../utils/photoItems");
const marketplace_service_1 = require("../marketplace/marketplace.service");
const audit_service_1 = require("../audit/audit.service");
const driver_orders_service_1 = require("../driver-orders/driver-orders.service");
const evidence_retention_1 = require("./evidence-retention");
const uploads_service_1 = require("../uploads/uploads.service");
const shopTitle_1 = require("../../utils/shopTitle");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SHOP_ANSWER_MS = 24 * HOUR;
/** A late order can't wait a day for the shop to look. */
const SHOP_ANSWER_LATE_MS = 30 * MINUTE;
const ITEM_REPORT_MS = 48 * HOUR;
const OTHER_REPORT_MS = 30 * DAY;
/** An answer the customer doesn't react to counts as accepted; after closing they can still come back this long. */
exports.CUSTOMER_REACT_MS = 7 * DAY;
const MAX_MESSAGES_PER_MINUTE = 10;
const LIST_LIMIT = 100;
const ITEM_KINDS = ["MISSING_ITEMS", "WRONG_ITEMS", "DAMAGED_ITEMS"];
const ADMIN_KINDS = ["NOT_RECEIVED", "DRIVER_PROBLEM"];
const TITLES = {
    LATE: "My order is late",
    MISSING_ITEMS: "Items are missing",
    WRONG_ITEMS: "I got the wrong items",
    DAMAGED_ITEMS: "Items are damaged or bad",
    NOT_RECEIVED: "It says delivered, but I didn't get it",
    DRIVER_PROBLEM: "Problem with the driver",
    PAYMENT: "Payment problem",
    OTHER: "Something else",
};
const ASK = {
    LATE: "Tell us more (optional)",
    MISSING_ITEMS: "Anything the shop should know? (optional)",
    WRONG_ITEMS: "What did you get instead?",
    DAMAGED_ITEMS: "What is wrong with them?",
    NOT_RECEIVED: "Did you check with your family, neighbours or the gate? Tell us what you know",
    DRIVER_PROBLEM: "What happened?",
    PAYMENT: "What is wrong with the amount or payment? Never share an OTP or PIN",
    OTHER: "What happened?",
};
const TEXT_OPTIONAL = ["LATE", "MISSING_ITEMS"];
const orderInclude = {
    items: true,
    branch: { select: shopTitle_1.shopTitleSelect },
    customer: { select: { name: true, phone: true } },
    assignedDriver: { select: { fullName: true, phone: true } },
};
const caseInclude = {
    events: { orderBy: { createdAt: "asc" } },
    salesOrder: { include: orderInclude },
    assignedAgent: { select: { id: true, fullName: true } },
};
const list = (value) => (Array.isArray(value) ? value : []);
const orderNumberOf = (order) => order.externalOrderNumber ?? order.orderNumber;
/** What the customer got: the order's items and the photo items they accepted. */
function deliveredItems(order) {
    const items = order.items.map((item) => ({
        id: item.id,
        name: [item.productNameSnapshot, item.variantNameSnapshot].filter((part) => part && part !== "Default").join(" · "),
        quantity: Number(item.quantity),
        unitPrice: Number(item.unitPrice),
    }));
    const photo = ((0, photoItems_1.parsePhotoItems)(order.photoItems)?.lines ?? [])
        .filter((line) => line.status === "ACCEPTED")
        .map((line) => ({ id: line.lineId, name: line.note || "Item from a photo", quantity: line.quantity, unitPrice: line.unitPrice ?? 0 }));
    return [...items, ...photo];
}
/** How many of each item are already in a report that is open or was paid back. */
function claimedQuantities(cases) {
    const claimed = new Map();
    for (const item of cases
        .filter((other) => other.status !== client_1.OrderCaseStatus.CLOSED || (other.paybackAmount ?? 0) > 0)
        .flatMap((other) => list(other.items))) {
        claimed.set(item.id, (claimed.get(item.id) ?? 0) + item.quantity);
    }
    return claimed;
}
/** The most that can be paid back for this order: what the customer paid, or the goods for a shop. */
function paybackLimit(order, side) {
    const goods = Math.ceil(Number(order.total));
    return side === "SHOP" ? goods : Math.max(goods, Math.ceil((0, orderPayment_1.parseOrderPayment)(order.deliveryAddress)?.amountPayable ?? 0));
}
function finishedAt(order) {
    return order.deliveredAt ?? order.updatedAt;
}
/** Which reports this order allows right now. */
function allowedKinds(order, driverAccepted, now = Date.now()) {
    const since = now - finishedAt(order).getTime();
    switch (order.status) {
        case client_1.SalesOrderStatus.PENDING:
            return ["OTHER"];
        case client_1.SalesOrderStatus.CONFIRMED:
        case client_1.SalesOrderStatus.READY:
        case client_1.SalesOrderStatus.OUT_FOR_DELIVERY:
            return ["LATE", ...(driverAccepted ? ["DRIVER_PROBLEM"] : []), "PAYMENT", "OTHER"];
        case client_1.SalesOrderStatus.DELIVERED:
            return [
                ...(since < ITEM_REPORT_MS ? ITEM_KINDS : []),
                ...(since < OTHER_REPORT_MS ? ["NOT_RECEIVED", "DRIVER_PROBLEM", "PAYMENT", "OTHER"] : []),
            ];
        default:
            return since < OTHER_REPORT_MS ? ["PAYMENT", "OTHER"] : [];
    }
}
/** Questions answered on the spot, from what the order says now. `chat`: who to write to about it. */
function quickAnswers(order, driverAccepted, eta) {
    const driver = order.assignedDriver?.fullName ?? "The driver";
    const answers = [];
    const where = (text, chat) => answers.push({ id: "WHERE", title: "Where is my order?", text, chat });
    const timing = eta === null ? " A live arrival estimate is unavailable." : ` Estimated arrival in ${eta} min.`;
    switch (order.status) {
        case client_1.SalesOrderStatus.PENDING:
            where("The shop hasn't accepted your order yet. If it doesn't answer in time, the order is cancelled by itself.", "SHOP");
            break;
        case client_1.SalesOrderStatus.CONFIRMED:
            where("The shop is packing your order. A driver is asked when it is packed.", "SHOP");
            break;
        case client_1.SalesOrderStatus.READY:
            if (driverAccepted) {
                where((order.arrivedForPickupAt ? `${driver} is at the shop, picking up your order.` : `Your order is packed. ${driver} is on the way to the shop.`) + timing, "DRIVER");
            }
            else
                where("Your order is packed. We are finding a driver.", "SHOP");
            break;
        case client_1.SalesOrderStatus.OUT_FOR_DELIVERY:
            where(`Your order from ${(0, shopTitle_1.shopTitle)(order.branch)} is out for delivery.` + timing, driverAccepted ? "DRIVER" : null);
            break;
        case client_1.SalesOrderStatus.DELIVERED:
            where(`Your order from ${(0, shopTitle_1.shopTitle)(order.branch)} is marked delivered. If it didn't arrive, choose the missing delivery option in Help.`, null);
            break;
        case client_1.SalesOrderStatus.CANCELLED:
            where("This order was cancelled.", null);
            break;
        case client_1.SalesOrderStatus.RETURNED:
            where("The driver returned this order to the shop.", null);
            break;
        default:
    }
    if (driverAccepted && (order.status === client_1.SalesOrderStatus.READY || order.status === client_1.SalesOrderStatus.OUT_FOR_DELIVERY)) {
        answers.push({
            id: "FIND_ME",
            title: "The driver can't find me",
            text: `Write ${driver} a landmark, the gate or your floor. The address itself can't be changed now.`,
            chat: "DRIVER",
        });
    }
    if (order.status === client_1.SalesOrderStatus.PENDING) {
        answers.push({ id: "CANCEL", title: "I want to cancel", text: "You can still cancel with the Cancel button on your order.", chat: null });
    }
    else if (order.status === client_1.SalesOrderStatus.CONFIRMED || order.status === client_1.SalesOrderStatus.READY) {
        answers.push({
            id: "CANCEL",
            title: "I want to cancel",
            text: "The shop has already accepted your order. Ask the shop in the chat: it can still cancel it for you.",
            chat: "SHOP",
        });
    }
    return answers;
}
async function loadCustomerOrder(scope) {
    const order = await prisma_1.prisma.salesOrder.findFirst({
        where: { organizationId: scope.organizationId, externalOrderId: scope.externalOrderId },
        include: orderInclude,
    });
    if (!order)
        throw ApiError_1.ApiError.notFound("Order not found");
    return order;
}
const photoReceiptScope = (scope, requestId) => ({
    clientRequestId: requestId,
    salesOrder: { organizationId: scope.organizationId, externalOrderId: scope.externalOrderId },
});
async function getCasePhotoReceipt(scope, requestId) {
    const row = await prisma_1.prisma.orderCase.findFirst({
        where: photoReceiptScope(scope, requestId),
        select: { id: true, photos: true, createdAt: true },
    });
    return { receipt: row ? { caseId: row.id, photos: list(row.photos), createdAt: row.createdAt.toISOString() } : null };
}
async function expireCasePhoto(scope, requestId, url) {
    const now = Date.now();
    const eligible = {
        ...photoReceiptScope(scope, requestId),
        salesOrder: { ...photoReceiptScope(scope, requestId).salesOrder, evidenceHoldReason: null },
        status: client_1.OrderCaseStatus.CLOSED,
        closedAt: { lte: new Date(now - exports.CUSTOMER_REACT_MS) },
        createdAt: { lte: new Date(now - env_1.env.ISSUE_PHOTO_RETENTION_DAYS * DAY) },
    };
    return prisma_1.prisma.$transaction(async (tx) => {
        // Acquire the write lock before reading the list to serialize expiry of multiple photos.
        const locked = await tx.orderCase.updateMany({ where: eligible, data: { status: client_1.OrderCaseStatus.CLOSED } });
        if (locked.count !== 1)
            return { expired: false };
        const row = await tx.orderCase.findFirstOrThrow({
            where: eligible,
            select: { id: true, organizationId: true, photos: true, expiredPhotoUrls: true },
        });
        if (!list(row.photos).includes(url))
            return { expired: false };
        const expired = list(row.expiredPhotoUrls);
        if (expired.includes(url))
            return { expired: true };
        await tx.orderCase.update({ where: { id: row.id }, data: { expiredPhotoUrls: [...expired, url] } });
        await tx.auditLog.create({ data: {
                organizationId: row.organizationId, entityType: "OrderCasePhoto", entityId: row.id,
                action: client_1.AuditAction.DELETE, meta: { reason: "RETENTION_EXPIRED" },
            } });
        return { expired: true };
    });
}
const driverHasAccepted = async (order) => Boolean((await (0, driver_orders_service_1.resolveDriverAcceptance)([order])).get(order.id));
const isOpenAgain = (row) => row.status === client_1.OrderCaseStatus.CLOSED && Date.now() - (row.closedAt?.getTime() ?? 0) < exports.CUSTOMER_REACT_MS;
function caseView(row, side) {
    const order = row.salesOrder;
    const open = row.status !== client_1.OrderCaseStatus.CLOSED;
    const items = list(row.items);
    const decided = row.decidedAt !== null;
    const payer = row.shopCanSee ? "SHOP" : "NEARCART";
    const myTurn = (side === "CUSTOMER" && row.status === client_1.OrderCaseStatus.WAITING_CUSTOMER) ||
        (side === "SHOP" && row.status === client_1.OrderCaseStatus.WAITING_SHOP) ||
        (side === "ADMIN" && row.status === client_1.OrderCaseStatus.WAITING_ADMIN);
    return {
        id: row.id,
        kind: row.kind,
        title: TITLES[row.kind],
        status: row.status,
        myTurn,
        items,
        description: row.description,
        photos: list(row.photos)
            .filter((url) => !list(row.expiredPhotoUrls).includes(url))
            .map(uploads_service_1.casePhotoViewUrl)
            .filter((url) => url !== null),
        bagDetails: row.bagDetails,
        createdAt: row.createdAt.toISOString(),
        /** When NearCart takes over if the shop stays silent. */
        shopAnswerBy: row.status === client_1.OrderCaseStatus.WAITING_SHOP ? (row.shopAnswerBy?.toISOString() ?? null) : null,
        /** Who pays if money goes back. */
        payer,
        ...(side === "ADMIN" ? {
            evidenceHold: { reason: order.evidenceHoldReason, revision: order.evidenceHoldRevision },
            assignment: {
                agent: row.assignedAgent,
                revision: row.assignmentRevision,
                canAssign: row.status === client_1.OrderCaseStatus.WAITING_ADMIN ||
                    (row.status === client_1.OrderCaseStatus.WAITING_CUSTOMER && row.assignedAgentId !== null),
            },
        } : {}),
        decision: decided
            ? { paybackAmount: row.paybackAmount ?? 0, note: row.decisionNote, by: row.decidedBy, payer }
            : null,
        events: row.events.map((event) => ({
            id: event.id,
            side: event.side,
            // Only colleagues see which of them wrote.
            authorName: side === "CUSTOMER" || event.side === "CUSTOMER" ? null : event.authorName,
            type: event.type,
            text: event.text,
            amount: event.amount,
            createdAt: event.createdAt.toISOString(),
        })),
        actions: {
            message: open,
            decide: side !== "CUSTOMER" && myTurn,
            /** "I got the money" for a payback, "That's fine" for a no. */
            accept: side === "CUSTOMER" && row.status === client_1.OrderCaseStatus.WAITING_CUSTOMER,
            toAdmin: side === "CUSTOMER" &&
                (row.status === client_1.OrderCaseStatus.WAITING_CUSTOMER ||
                    (row.status === client_1.OrderCaseStatus.WAITING_SHOP && row.shopRepliedAt !== null) ||
                    isOpenAgain(row)),
        },
        order: {
            id: order.id,
            orderNumber: orderNumberOf(order),
            shopName: (0, shopTitle_1.shopTitle)(order.branch),
            ...(side === "CUSTOMER"
                ? {}
                : {
                    organizationId: order.organizationId,
                    status: order.status,
                    customer: order.customer,
                    deliveredAt: order.deliveredAt?.toISOString() ?? null,
                    driver: order.assignedDriver,
                    pickupPhotos: (0, uploads_service_1.driverPhotoViewUrls)(order.pickupPhotoUrls, "pickup", order.pickupPhotoUrl),
                    deliveryPhotos: (0, uploads_service_1.driverPhotoViewUrls)(order.deliveryProofPhotoUrls, "delivery", order.deliveryProofPhotoUrl),
                    itemsTotal: Math.round(items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0)),
                    paybackLimit: row.supportRequested && ITEM_KINDS.includes(row.kind) && !items.length ? 0 : paybackLimit(order, side),
                }),
        },
    };
}
async function setCaseEvidenceHold(viewer, caseId, input) {
    if (viewer.side !== "ADMIN")
        throw ApiError_1.ApiError.forbidden("Only NearCart support can change an evidence hold");
    const row = await prisma_1.prisma.orderCase.findUnique({ where: { id: caseId }, select: { salesOrderId: true, organizationId: true } });
    if (!row)
        throw ApiError_1.ApiError.notFound("Report not found");
    await prisma_1.prisma.$transaction(async (tx) => {
        const result = await tx.salesOrder.updateMany({
            where: { id: row.salesOrderId, evidenceHoldRevision: input.expectedRevision, ...(0, evidence_retention_1.idleDriverPhotoCleanup)(new Date()) },
            data: { evidenceHoldReason: input.hold ? input.reason : null, evidenceHoldRevision: { increment: 1 } },
        });
        if (!result.count)
            throw ApiError_1.ApiError.conflict("Evidence changed or cleanup is in progress. Refresh and try again.", { code: "EVIDENCE_HOLD_CONFLICT" });
        await tx.auditLog.create({ data: {
                actorUserId: viewer.userId, organizationId: row.organizationId, entityId: row.salesOrderId,
                action: client_1.AuditAction.UPDATE, entityType: "OrderEvidenceHold",
                meta: { caseId, hold: input.hold, reason: input.reason },
            } });
    });
    return getCase(viewer, caseId);
}
/** Everything the customer's help screen needs. */
async function getOrderHelp(scope) {
    const order = await loadCustomerOrder(scope);
    const [accepted, cases] = await Promise.all([
        driverHasAccepted(order),
        prisma_1.prisma.orderCase.findMany({ where: { salesOrderId: order.id }, include: caseInclude, orderBy: { createdAt: "desc" } }),
    ]);
    const claimed = claimedQuantities(cases);
    const items = deliveredItems(order)
        .map((item) => ({ ...item, quantity: item.quantity - (claimed.get(item.id) ?? 0) }))
        .filter((item) => item.quantity > 0);
    const busy = new Set(cases.filter((row) => row.status !== client_1.OrderCaseStatus.CLOSED).map((row) => row.kind));
    const tracking = accepted && (order.status === client_1.SalesOrderStatus.READY || order.status === client_1.SalesOrderStatus.OUT_FOR_DELIVERY)
        ? await (0, marketplace_service_1.getSalesOrderByExternalId)(scope.externalOrderId)
        : null;
    const eta = tracking?.status === order.status && tracking.driverAssignedAt === order.assignedAt?.toISOString()
        ? tracking.deliveryEtaMinutes
        : null;
    return {
        orderNumber: orderNumberOf(order),
        answers: quickAnswers(order, accepted, eta),
        topics: allowedKinds(order, accepted)
            .filter((kind) => (ITEM_KINDS.includes(kind) ? items.length > 0 : !busy.has(kind)))
            .map((kind) => ({
            kind,
            title: TITLES[kind],
            question: ASK[kind],
            textRequired: !TEXT_OPTIONAL.includes(kind),
            pickItems: ITEM_KINDS.includes(kind),
            goesTo: startsWithShop(kind, order) ? "SHOP" : "NEARCART",
        })),
        items,
        cases: cases.map((row) => caseView(row, "CUSTOMER")),
    };
}
/** A late order the driver already carries is nothing the shop can speed up. */
function startsWithShop(kind, order) {
    return !ADMIN_KINDS.includes(kind) && !(kind === "LATE" && order.status === client_1.SalesOrderStatus.OUT_FOR_DELIVERY);
}
async function openOrderCase(scope, input) {
    const order = await loadCustomerOrder(scope);
    const key = { salesOrderId_clientRequestId: { salesOrderId: order.id, clientRequestId: input.clientRequestId } };
    const { kind } = input;
    if (input.bagDetails && kind !== "MISSING_ITEMS")
        throw ApiError_1.ApiError.badRequest("Bag details are available for missing-item reports.");
    const picked = new Map();
    if (ITEM_KINDS.includes(kind)) {
        for (const item of input.items)
            picked.set(item.id, (picked.get(item.id) ?? 0) + item.quantity);
    }
    const replay = (row) => {
        const bags = row.bagDetails;
        const previousItems = list(row.items);
        const previousPhotos = list(row.photos);
        if (row.kind !== kind || row.supportRequested !== Boolean(input.supportRequested) || (row.description ?? "") !== input.text ||
            bags?.received !== input.bagDetails?.received || bags?.seal !== input.bagDetails?.seal ||
            previousItems.length !== picked.size || previousItems.some(({ id, quantity }) => picked.get(id) !== quantity) ||
            previousPhotos.length !== input.photos.length || previousPhotos.some((photo, index) => photo !== input.photos[index])) {
            throw ApiError_1.ApiError.conflict("The original report was already sent. Open it from order help to review it.", {
                code: "CASE_REQUEST_ID_REUSED",
            });
        }
        return caseView(row, "CUSTOMER");
    };
    const sent = await prisma_1.prisma.orderCase.findUnique({ where: key, include: caseInclude });
    if (sent)
        return replay(sent);
    const accepted = await driverHasAccepted(order);
    if (!allowedKinds(order, accepted).includes(kind)) {
        throw ApiError_1.ApiError.conflict(ITEM_KINDS.includes(kind) && order.status === client_1.SalesOrderStatus.DELIVERED
            ? "Items can be reported for 48 hours after delivery"
            : "Your order has changed. Please look at the help options again.", { code: "NOT_AVAILABLE" });
    }
    if (!input.supportRequested && !input.text && !TEXT_OPTIONAL.includes(kind))
        throw ApiError_1.ApiError.badRequest("Please tell us what happened");
    const ordered = new Map(deliveredItems(order).map((item) => [item.id, item]));
    if (!input.supportRequested && ITEM_KINDS.includes(kind) && picked.size === 0)
        throw ApiError_1.ApiError.badRequest("Pick at least one item");
    const items = [...picked].map(([id, quantity]) => {
        const item = ordered.get(id);
        if (!item)
            throw ApiError_1.ApiError.badRequest("One of these items is not in your order");
        return { ...item, quantity };
    });
    const withShop = !input.supportRequested && startsWithShop(kind, order);
    const now = Date.now();
    try {
        const created = await prisma_1.prisma.$transaction(async (tx) => {
            // Created first: that takes the write lock, so two reports at once can't both pass the check below.
            const row = await tx.orderCase.create({
                data: {
                    salesOrderId: order.id,
                    organizationId: order.organizationId,
                    branchId: order.branchId,
                    kind,
                    status: withShop ? client_1.OrderCaseStatus.WAITING_SHOP : client_1.OrderCaseStatus.WAITING_ADMIN,
                    shopCanSee: withShop,
                    supportRequested: input.supportRequested ?? false,
                    items: items.length ? items : undefined,
                    description: input.text || null,
                    photos: input.photos.length ? input.photos : undefined,
                    bagDetails: input.bagDetails,
                    shopAnswerBy: withShop ? new Date(now + (kind === "LATE" ? SHOP_ANSWER_LATE_MS : SHOP_ANSWER_MS)) : null,
                    clientRequestId: input.clientRequestId,
                },
                include: caseInclude,
            });
            // Recheck the snapshot after acquiring the database write lock. In particular, a
            // replacement must not silently remap a complaint to the new delivery driver.
            const current = row.salesOrder;
            const driverChanged = kind === "DRIVER_PROBLEM" && (current.assignedDriverId !== order.assignedDriverId ||
                current.assignedAt?.getTime() !== order.assignedAt?.getTime());
            if (current.status !== order.status || driverChanged || !allowedKinds(current, accepted).includes(kind)) {
                throw ApiError_1.ApiError.conflict("Your order has changed. Please look at the help options again.", { code: "NOT_AVAILABLE" });
            }
            const all = await tx.orderCase.findMany({ where: { salesOrderId: order.id } });
            if (!ITEM_KINDS.includes(kind)) {
                if (all.some((other) => other.id !== row.id && other.kind === kind && other.status !== client_1.OrderCaseStatus.CLOSED)) {
                    throw ApiError_1.ApiError.conflict("You already have an open report about this", { code: "ALREADY_REPORTED" });
                }
            }
            else {
                if (!items.length && all.some((other) => other.id !== row.id && other.kind === kind && other.status !== client_1.OrderCaseStatus.CLOSED && !list(other.items).length)) {
                    throw ApiError_1.ApiError.conflict("You already have an open report about this", { code: "ALREADY_REPORTED" });
                }
                const claimed = claimedQuantities(all);
                for (const { id } of items) {
                    if ((claimed.get(id) ?? 0) > ordered.get(id).quantity) {
                        throw ApiError_1.ApiError.conflict(`You can't report more of "${ordered.get(id).name}" than you ordered`, { code: "TOO_MANY" });
                    }
                }
            }
            return row;
        });
        if (withShop)
            tellShop(created, "New report from a customer");
        else
            tellAdmins(created, "New report from a customer");
        return caseView(created, "CUSTOMER");
    }
    catch (error) {
        if (error instanceof client_1.Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
            const existing = await prisma_1.prisma.orderCase.findUnique({ where: key, include: caseInclude });
            if (existing)
                return replay(existing);
        }
        throw error;
    }
}
async function loadForCustomer(scope, caseId) {
    const row = await prisma_1.prisma.orderCase.findFirst({
        where: { id: caseId, salesOrder: { organizationId: scope.organizationId, externalOrderId: scope.externalOrderId } },
        include: caseInclude,
    });
    if (!row)
        throw ApiError_1.ApiError.notFound("Report not found");
    return row;
}
async function loadForStaff(viewer, caseId) {
    const row = await prisma_1.prisma.orderCase.findFirst({
        where: { id: caseId, ...(viewer.side === "SHOP" ? { organizationId: viewer.organizationId, shopCanSee: true } : {}) },
        include: caseInclude,
    });
    if (!row)
        throw ApiError_1.ApiError.notFound("Report not found");
    if (viewer.side === "SHOP")
        (0, branchAccess_1.assertBranchAccessOrThrow)(viewer.branchAccess, row.branchId);
    return row;
}
const nameOf = async (userId) => (await prisma_1.prisma.user.findUnique({ where: { id: userId }, select: { fullName: true } }))?.fullName ?? null;
/** Changes the case only if it is still as it was read, and writes down what happened. */
async function move(row, from, data, event, 
/** Runs after the write, so it holds the write lock; throwing undoes the change. */
check) {
    const done = await prisma_1.prisma.$transaction(async (tx) => {
        const { count } = await tx.orderCase.updateMany({ where: { id: row.id, status: { in: from } }, data });
        if (count !== 1)
            return false;
        await check?.(tx);
        await tx.orderCaseEvent.create({ data: { ...event, caseId: row.id } });
        return true;
    });
    if (!done)
        throw ApiError_1.ApiError.conflict("This report has changed. Please look at it again.", { code: "CHANGED" });
    return prisma_1.prisma.orderCase.findUniqueOrThrow({ where: { id: row.id }, include: caseInclude });
}
async function addMessage(row, side, authorName, input) {
    const sent = { caseId_side_clientId: { caseId: row.id, side, clientId: input.clientId } };
    return prisma_1.prisma.$transaction(async (tx) => {
        // Acquire SQLite's write lock before checking the current state and message limit.
        const current = await tx.orderCase.update({
            where: { id: row.id },
            data: { assignmentRevision: { increment: 0 } },
            select: { status: true, shopRepliedAt: true },
        });
        const previous = await tx.orderCaseEvent.findUnique({ where: sent });
        if (previous) {
            if (previous.text !== input.text)
                throw ApiError_1.ApiError.conflict("This message ID was already used for different text", { code: "CASE_MESSAGE_ID_REUSED" });
            return null;
        }
        if (current.status === client_1.OrderCaseStatus.CLOSED)
            throw ApiError_1.ApiError.conflict("This report is closed", { code: "CLOSED" });
        const now = Date.now();
        const recent = await tx.orderCaseEvent.count({
            where: { caseId: row.id, side, type: "MESSAGE", createdAt: { gt: new Date(now - MINUTE) } },
        });
        if (recent >= MAX_MESSAGES_PER_MINUTE) {
            throw new ApiError_1.ApiError(429, "Too many messages at once. Please wait a moment.", { code: "TOO_MANY_MESSAGES" });
        }
        await tx.orderCaseEvent.create({
            data: { caseId: row.id, side, authorName, type: "MESSAGE", text: input.text, clientId: input.clientId },
        });
        if (side === "SHOP" && current.status === client_1.OrderCaseStatus.WAITING_SHOP && !current.shopRepliedAt) {
            await tx.orderCase.update({
                where: { id: row.id },
                data: { shopRepliedAt: new Date(now), shopAnswerBy: new Date(now + SHOP_ANSWER_MS) },
            });
        }
        return tx.orderCase.findUniqueOrThrow({ where: { id: row.id }, include: caseInclude });
    });
}
async function sendCustomerCaseMessage(scope, caseId, input) {
    const row = await loadForCustomer(scope, caseId);
    const fresh = await addMessage(row, "CUSTOMER", null, input);
    if (fresh) {
        const withShop = fresh.shopCanSee && fresh.status !== client_1.OrderCaseStatus.WAITING_ADMIN && fresh.decidedBy !== "ADMIN";
        if (withShop)
            tellShop(fresh, "A customer wrote about a report");
        else
            tellAdmins(fresh, "A customer wrote about a report");
    }
    return caseView(fresh ?? (await loadForCustomer(scope, caseId)), "CUSTOMER");
}
async function acceptCaseAnswer(scope, caseId) {
    const row = await loadForCustomer(scope, caseId);
    if (row.status === client_1.OrderCaseStatus.CLOSED)
        return caseView(row, "CUSTOMER"); // pressed twice
    const closed = await move(row, [client_1.OrderCaseStatus.WAITING_CUSTOMER], { status: client_1.OrderCaseStatus.CLOSED, closedAt: new Date() }, { side: "CUSTOMER", type: "CONFIRMED", amount: row.paybackAmount });
    return caseView(closed, "CUSTOMER");
}
async function askAdmin(scope, caseId, text) {
    const row = await loadForCustomer(scope, caseId);
    if (row.status === client_1.OrderCaseStatus.WAITING_ADMIN)
        return caseView(row, "CUSTOMER"); // pressed twice
    if (!caseView(row, "CUSTOMER").actions.toAdmin) {
        throw ApiError_1.ApiError.conflict("The shop still has time to answer this report", { code: "TOO_EARLY" });
    }
    const moved = await move(row, [row.status], { status: client_1.OrderCaseStatus.WAITING_ADMIN, closedAt: null, shopAnswerBy: null }, { side: "CUSTOMER", type: "TO_ADMIN", text });
    tellAdmins(moved, "A customer is not satisfied");
    return caseView(moved, "CUSTOMER");
}
async function listCases(viewer, filters) {
    const { open, status, kind, olderThanHours, orderNumber, owner } = filters;
    if (owner && viewer.side !== "ADMIN")
        throw ApiError_1.ApiError.forbidden("Only NearCart support can filter by agent");
    const branch = viewer.side === "SHOP" ? (0, branchAccess_1.resolveBranchFilter)(viewer.branchAccess) : undefined;
    const scope = viewer.side === "SHOP"
        ? { organizationId: viewer.organizationId, shopCanSee: true, ...(branch ? { branchId: Array.isArray(branch) ? { in: branch } : branch } : {}) }
        : {};
    const mine = viewer.side === "SHOP" ? client_1.OrderCaseStatus.WAITING_SHOP : client_1.OrderCaseStatus.WAITING_ADMIN;
    const [rows, waiting] = await Promise.all([
        prisma_1.prisma.orderCase.findMany({
            where: {
                ...scope,
                status: status ?? (open ? { not: client_1.OrderCaseStatus.CLOSED } : client_1.OrderCaseStatus.CLOSED),
                kind,
                ...(owner && { assignedAgentId: owner === "mine" ? viewer.userId : null }),
                ...(olderThanHours && { createdAt: { lte: new Date(Date.now() - olderThanHours * HOUR) } }),
                ...(orderNumber && { salesOrder: { OR: [{ orderNumber }, { externalOrderNumber: orderNumber }] } }),
            },
            include: caseInclude,
            orderBy: { createdAt: open ? "asc" : "desc" },
            take: LIST_LIMIT,
        }),
        prisma_1.prisma.orderCase.count({ where: { ...scope, status: mine } }),
    ]);
    const notes = viewer.side === "ADMIN" ? await privateNotesFor(rows.map(({ id }) => id)) : null;
    const items = rows.map((row) => ({
        ...caseView(row, viewer.side),
        ...(notes && { privateNotes: notes.get(row.id) ?? [] }),
    }));
    // What this person has to answer comes first, the oldest on top.
    return { waiting, items: open ? [...items.filter((item) => item.myTurn), ...items.filter((item) => !item.myTurn)] : items };
}
async function getCase(viewer, caseId) {
    const view = caseView(await loadForStaff(viewer, caseId), viewer.side);
    if (viewer.side !== "ADMIN")
        return view;
    return { ...view, privateNotes: (await privateNotesFor([caseId])).get(caseId) ?? [] };
}
const activeSupportAgents = { platformRole: "SUPER_ADMIN", isActive: true };
async function listCaseAgents(viewer) {
    if (viewer.side !== "ADMIN")
        throw ApiError_1.ApiError.forbidden("Only NearCart support can view agents");
    return {
        selfId: viewer.userId,
        items: await prisma_1.prisma.user.findMany({
            where: activeSupportAgents,
            select: { id: true, fullName: true },
            orderBy: [{ fullName: "asc" }, { id: "asc" }],
        }),
    };
}
async function assignCase(viewer, caseId, input) {
    if (viewer.side !== "ADMIN")
        throw ApiError_1.ApiError.forbidden("Only NearCart support can assign reports");
    const row = await loadForStaff(viewer, caseId);
    const eligible = row.status === client_1.OrderCaseStatus.WAITING_ADMIN ||
        (row.status === client_1.OrderCaseStatus.WAITING_CUSTOMER && row.assignedAgentId !== null);
    if (!eligible || row.assignmentRevision !== input.expectedRevision) {
        throw ApiError_1.ApiError.conflict("This report changed. Refresh before changing its owner.");
    }
    if (row.assignedAgentId === input.agentId)
        return getCase(viewer, caseId);
    if (input.agentId && !(await prisma_1.prisma.user.findFirst({ where: { id: input.agentId, ...activeSupportAgents }, select: { id: true } }))) {
        throw ApiError_1.ApiError.badRequest("Choose an active NearCart support agent.");
    }
    await prisma_1.prisma.$transaction(async (tx) => {
        const changed = await tx.orderCase.updateMany({
            where: { id: caseId, status: row.status, assignmentRevision: input.expectedRevision, assignedAgentId: row.assignedAgentId },
            data: { assignedAgentId: input.agentId, assignmentRevision: { increment: 1 } },
        });
        if (changed.count !== 1)
            throw ApiError_1.ApiError.conflict("This report changed. Refresh before changing its owner.");
        if (input.agentId && !(await tx.user.findFirst({ where: { id: input.agentId, ...activeSupportAgents }, select: { id: true } }))) {
            throw ApiError_1.ApiError.badRequest("Choose an active NearCart support agent.");
        }
        await (0, audit_service_1.createAuditLog)(tx, {
            actorUserId: viewer.userId,
            action: client_1.AuditAction.UPDATE,
            entityType: "OrderCase",
            entityId: caseId,
            before: { assignedAgentId: row.assignedAgentId, revision: row.assignmentRevision },
            after: { assignedAgentId: input.agentId, revision: input.expectedRevision + 1 },
        });
    });
    return getCase(viewer, caseId);
}
async function privateNotesFor(caseIds) {
    const rows = await prisma_1.prisma.orderCasePrivateNote.findMany({
        where: { caseId: { in: caseIds } },
        select: { caseId: true, id: true, authorName: true, text: true, createdAt: true },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    const byCase = new Map();
    for (const { caseId, ...note } of rows) {
        const notes = byCase.get(caseId) ?? [];
        notes.push(note);
        byCase.set(caseId, notes);
    }
    return byCase;
}
async function addPrivateCaseNote(viewer, caseId, input) {
    if (viewer.side !== "ADMIN")
        throw ApiError_1.ApiError.forbidden("Only NearCart support can add private notes");
    await loadForStaff(viewer, caseId);
    const key = { caseId, authorId: viewer.userId, clientId: input.clientId };
    const note = await prisma_1.prisma.orderCasePrivateNote.upsert({
        where: { caseId_authorId_clientId: key },
        create: { ...key, authorName: await nameOf(viewer.userId), text: input.text },
        update: {},
    });
    if (note.text !== input.text)
        throw ApiError_1.ApiError.conflict("This note ID was already used for different text");
    return getCase(viewer, caseId);
}
async function sendStaffCaseMessage(viewer, caseId, input) {
    const row = await loadForStaff(viewer, caseId);
    const fresh = await addMessage(row, viewer.side, await nameOf(viewer.userId), input);
    if (fresh) {
        tellCustomer(fresh, viewer.side);
    }
    return getCase(viewer, caseId);
}
async function decideCase(viewer, caseId, input) {
    const row = await loadForStaff(viewer, caseId);
    const { paybackAmount } = input;
    if (paybackAmount > 0 && row.supportRequested && ITEM_KINDS.includes(row.kind) && !list(row.items).length) {
        throw ApiError_1.ApiError.badRequest("An item report needs affected items before a payback can be recorded");
    }
    if (paybackAmount === 0 && !input.note)
        throw ApiError_1.ApiError.badRequest("Tell the customer why");
    const now = new Date();
    const moved = await move(row, [viewer.side === "SHOP" ? client_1.OrderCaseStatus.WAITING_SHOP : client_1.OrderCaseStatus.WAITING_ADMIN], {
        status: client_1.OrderCaseStatus.WAITING_CUSTOMER,
        paybackAmount,
        decisionNote: input.note || null,
        decidedBy: viewer.side,
        decidedAt: now,
        shopAnswerBy: null,
        ...(viewer.side === "SHOP" ? { shopRepliedAt: now } : {}),
    }, {
        side: viewer.side,
        authorName: await nameOf(viewer.userId),
        type: paybackAmount > 0 ? "PAYBACK" : "NO_PAYBACK",
        text: input.note || null,
        amount: paybackAmount || null,
    }, async (tx) => {
        // All reports on this order together, so two answers given at once can't pass the limit.
        const { _sum } = await tx.orderCase.aggregate({ where: { salesOrderId: row.salesOrderId }, _sum: { paybackAmount: true } });
        const left = paybackLimit(row.salesOrder, viewer.side) - ((_sum.paybackAmount ?? 0) - paybackAmount);
        if (paybackAmount > left)
            throw ApiError_1.ApiError.badRequest(`At most ₹${Math.max(0, left)} can be paid back for this order`);
    });
    tellCustomer(moved, viewer.side);
    if (viewer.side === "ADMIN" && moved.shopCanSee) {
        tellShop(moved, paybackAmount > 0 ? `NearCart decided: pay back ₹${paybackAmount}` : "NearCart decided on a report");
    }
    return caseView(moved, viewer.side);
}
/** Silent shops hand over to NearCart; answers nobody objected to are closed. Run every minute. */
async function sweepOrderCases(now = new Date()) {
    const overdue = await prisma_1.prisma.orderCase.findMany({
        where: { status: client_1.OrderCaseStatus.WAITING_SHOP, shopAnswerBy: { lte: now } },
        include: caseInclude,
        take: LIST_LIMIT,
    });
    const ignored = await prisma_1.prisma.orderCase.findMany({
        where: { status: client_1.OrderCaseStatus.WAITING_CUSTOMER, decidedAt: { lte: new Date(now.getTime() - exports.CUSTOMER_REACT_MS) } },
        include: caseInclude,
        take: LIST_LIMIT,
    });
    for (const row of overdue) {
        await move(row, [client_1.OrderCaseStatus.WAITING_SHOP], { status: client_1.OrderCaseStatus.WAITING_ADMIN, shopAnswerBy: null }, { side: "SYSTEM", type: "TO_ADMIN" })
            .then((moved) => tellAdmins(moved, "A shop didn't answer in time"))
            .catch((error) => console.warn(`[order-help] Could not hand over case ${row.id}`, error));
    }
    for (const row of ignored) {
        await move(row, [client_1.OrderCaseStatus.WAITING_CUSTOMER], { status: client_1.OrderCaseStatus.CLOSED, closedAt: now }, { side: "SYSTEM", type: "CLOSED" })
            .catch((error) => console.warn(`[order-help] Could not close case ${row.id}`, error));
    }
    return { toAdmin: overdue.length, closed: ignored.length };
}
const failed = (who, row) => (error) => console.warn(`[order-help] Failed to notify ${who} about case ${row.id}`, error);
const pushOf = (row, title) => ({
    title,
    body: `Order #${orderNumberOf(row.salesOrder)}: ${TITLES[row.kind]}`,
    channelId: "order_alert",
});
function tellShop(row, title) {
    void (0, push_notification_service_1.sendPushToOrgStaff)(row.organizationId, { ...pushOf(row, title), data: { type: "ORDER_CASE", caseId: row.id } }, { branchId: row.branchId }).catch(failed("the shop", row));
}
function tellAdmins(row, title) {
    void (0, push_notification_service_1.sendPushToAdmins)({ ...pushOf(row, title), data: { type: "ORDER_CASE", caseId: row.id, desk: "ADMIN" } }).catch(failed("NearCart", row));
}
function tellCustomer(row, side) {
    void (0, order_event_webhook_service_1.notifyOrderEvent)({
        externalOrderId: row.salesOrder.externalOrderId,
        status: row.salesOrder.status,
        eventType: "CASE_UPDATE",
        orderCase: { id: row.id, fromShop: side === "SHOP" },
    }).catch(failed("the customer", row));
}
