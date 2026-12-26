"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.sweepExpiredPendingOrders = sweepExpiredPendingOrders;
exports.sendConfirmationDeadlineWarnings = sendConfirmationDeadlineWarnings;
exports.resetConfirmationDeadlineWarnings = resetConfirmationDeadlineWarnings;
exports.remindUnpackedOrders = remindUnpackedOrders;
exports.callShopsForLaterOrders = callShopsForLaterOrders;
exports.registerOrderConfirmationSweep = registerOrderConfirmationSweep;
const node_cron_1 = require("node-cron");
const client_1 = require("@prisma/client");
const env_1 = require("../config/env");
const prisma_1 = require("../config/prisma");
const roles_1 = require("../constants/roles");
const add_items_service_1 = require("../modules/sales-orders/add-items.service");
const shop_status_service_1 = require("../modules/shop-status/shop-status.service");
const dispatch_service_1 = require("../modules/dispatch/dispatch.service");
const sales_orders_service_1 = require("../modules/sales-orders/sales-orders.service");
const notifications_service_1 = require("../modules/notifications/notifications.service");
const push_notification_service_1 = require("../services/push-notification.service");
const deliveryWindow_1 = require("../utils/deliveryWindow");
const partialFulfilment_1 = require("../utils/partialFulfilment");
const photoItems_1 = require("../utils/photoItems");
const roadReports_1 = require("../utils/roadReports");
const AUTO_CANCEL_REASON = "Shop did not confirm in time (auto-cancelled)";
const PHOTO_PRICES_EXPIRED_REASON = "Customer did not answer the prices in time (auto-cancelled)";
/**
 * Hard cap on how many overdue orders one tick will touch.
 *
 * The query below is indexed (SalesOrder [status, confirmationDeadlineAt]) so FINDING the rows is
 * cheap at any table size, but each row is then processed one at a time, each doing its own
 * transaction, audit write and outbound notification. Unbounded, a backlog — the process was down
 * for a few hours, a deploy paused the cron, an incident left thousands of orders past their
 * deadline — would make a single tick run for minutes while the next tick starts on top of it. The
 * cap turns that into steady drainage at CONFIRMATION_SWEEP_BATCH_SIZE per minute instead, which
 * for a deadline measured in minutes is far more than real traffic ever produces.
 */
const CONFIRMATION_SWEEP_BATCH_SIZE = 200;
/**
 * Guards against overlapping ticks. node-cron fires on the wall clock regardless of whether the
 * previous run has finished, so a slow tick (a sluggish database, a large batch) would otherwise
 * have a second run select the same rows and race it — every one of those duplicates then failing
 * its status guard and being counted as an error.
 */
let sweepInFlight = false;
/**
 * Finds every PENDING SalesOrder whose confirmationDeadlineAt has passed and auto-rejects it,
 * routing through the existing staff-facing rejectSalesOrder (actorUserId: null — same nullable-
 * actor pattern already used for the nearest-free-driver auto-assign path in
 * sales-orders.service.ts) so the exact same audit-log write, stock-untouched invariant (nothing
 * was ever deducted for a PENDING order), and reverse-webhook notification all fire identically to a staff-initiated reject — except the
 * webhook's eventType, which is "AUTO_CANCELLED" (not "REJECTED") so NearCart tells the customer
 * the shop didn't confirm in time rather than that it declined the order — the customer is
 * notified immediately either way, per the confirmed product decision that auto-cancels notify
 * the customer.
 *
 * PARTIAL FULFILMENT (see utils/partialFulfilment.ts): an order the shop has asked the customer
 * to approve a REDUCED version of deliberately stays PENDING while the customer decides, which
 * means it lands squarely in this sweep's query. Auto-rejecting it here would silently kill a
 * live order the shop is actively negotiating — so a proposal still inside its own `expiresAt`
 * window is skipped outright, and one that has run out is routed to `expirePartialFulfilment`
 * (cancel, reason "Customer did not respond…", shop notified) instead of the shop-didn't-confirm
 * auto-reject, which would blame the wrong party. Proposing also pushes the order's
 * `confirmationDeadlineAt` out to the proposal's `expiresAt`, so in practice this sweep only sees
 * such an order at exactly the moment it should act on it; the state check below is belt-and-
 * braces for rows where that write and this read disagree.
 *
 * Exported as a plain function (not just the cron registration) so it can be invoked directly in
 * tests/manual verification without waiting for the schedule to tick.
 */
async function sweepExpiredPendingOrders() {
    let overdue;
    try {
        // Bug fixed 2026-07-27 (found via live end-to-end test): this query previously ran
        // unguarded. A transient DB error here (e.g. connection-pool exhaustion) rejected the
        // promise returned by this function; since registerOrderConfirmationSweep's cron callback
        // fires it as `void sweepExpiredPendingOrders()`, that rejection was unhandled — Node treats
        // an unhandled promise rejection as fatal by default, which crashed the entire backend
        // process on the next scheduled tick. Every DB call in this file must be inside a try/catch
        // for exactly this reason: this function runs unattended, once a minute, forever.
        overdue = await prisma_1.prisma.salesOrder.findMany({
            where: {
                status: client_1.SalesOrderStatus.PENDING,
                confirmationDeadlineAt: { lt: new Date() },
            },
            select: { id: true, organizationId: true, branchId: true, deliveryAddress: true, photoItems: true },
            // Oldest deadline first, so a backlog drains in the order customers have been waiting
            // rather than in whatever order the storage engine happens to return.
            orderBy: { confirmationDeadlineAt: "asc" },
            take: CONFIRMATION_SWEEP_BATCH_SIZE,
        });
    }
    catch (error) {
        console.warn("[order-confirmation-sweep] Failed to query overdue orders — skipping this tick", error);
        return { processed: 0, failed: 0 };
    }
    let processed = 0;
    let failed = 0;
    const now = Date.now();
    const unansweredBranches = new Map();
    for (const order of overdue) {
        try {
            const proposal = (0, partialFulfilment_1.parsePartialFulfilment)(order.deliveryAddress);
            if (proposal?.state === "AWAITING_CUSTOMER") {
                const expiresAt = Date.parse(proposal.expiresAt);
                // Still inside the customer's window — leave it alone. This is the check that stops the
                // sweep from killing orders mid-negotiation.
                if (Number.isFinite(expiresAt) && expiresAt > now) {
                    continue;
                }
                await (0, sales_orders_service_1.expirePartialFulfilment)(order.organizationId, order.id);
                processed += 1;
                continue;
            }
            if ((0, photoItems_1.parsePhotoItems)(order.photoItems)?.state === "AWAITING_CUSTOMER") {
                await (0, sales_orders_service_1.rejectSalesOrder)(order.organizationId, order.id, null, PHOTO_PRICES_EXPIRED_REASON, {
                    autoCancelled: true,
                    photoPricesExpired: true,
                });
                processed += 1;
                continue;
            }
            await (0, sales_orders_service_1.rejectSalesOrder)(order.organizationId, order.id, null, AUTO_CANCEL_REASON, { autoCancelled: true });
            unansweredBranches.set(order.branchId, order.organizationId);
            processed += 1;
        }
        catch (error) {
            // One bad row (e.g. a concurrent staff confirm/reject racing this same order) must never
            // stop the sweep from processing the rest of the batch.
            failed += 1;
            console.warn(`[order-confirmation-sweep] Failed to auto-cancel order ${order.id}`, error);
        }
    }
    for (const [branchId, organizationId] of unansweredBranches) {
        await closeIfNotAnswering(organizationId, branchId).catch((error) => console.warn(`[order-confirmation-sweep] Could not close branch ${branchId} after unanswered orders`, error));
    }
    if (processed > 0 || failed > 0) {
        console.log(`[order-confirmation-sweep] Processed ${processed} auto-cancellation(s), ${failed} failure(s).`);
    }
    return { processed, failed };
}
const UNANSWERED_WITHIN_MS = 3 * 60 * 60_000;
/** The branch's newest customer orders all ran out unanswered: close it for the day and say so. */
async function closeIfNotAnswering(organizationId, branchId) {
    const limit = env_1.env.SHOP_AUTO_CLOSE_AFTER_MISSED;
    if (limit === 0)
        return;
    const latest = await prisma_1.prisma.salesOrder.findMany({
        where: { branchId, externalOrderId: { not: null }, createdAt: { gt: new Date(Date.now() - UNANSWERED_WITHIN_MS) } },
        orderBy: { createdAt: "desc" },
        take: limit,
        select: { status: true, rejectionReason: true },
    });
    const unanswered = latest.filter((order) => order.status === client_1.SalesOrderStatus.REJECTED && order.rejectionReason === AUTO_CANCEL_REASON);
    if (unanswered.length < limit || !(await (0, shop_status_service_1.closeShopNotAnswering)(organizationId, branchId)))
        return;
    const branch = await prisma_1.prisma.branch.findUnique({ where: { id: branchId }, select: { name: true } });
    const title = "We closed your shop for now";
    const body = `${limit === 1 ? "An order" : `The last ${limit} orders`} at ${branch?.name ?? "your shop"} got no answer, so customers can't order. Open again when you're back.`;
    const data = { type: "SHOP_AUTO_CLOSED", organizationId };
    await (0, notifications_service_1.recordNotificationLog)(prisma_1.prisma, { organizationId, type: "SHOP_AUTO_CLOSED", title, body, data, branchId });
    await (0, push_notification_service_1.sendPushToOrgStaff)(organizationId, { title, body, data, channelId: "order_alert" }, { branchId, roles: roles_1.MANAGER_ROLES });
}
/**
 * How long before the confirmation deadline the branch's managers get a "confirm or it will be
 * cancelled" push, and how wide the slice of deadlines one tick picks up. The slice is a little
 * wider than the every-minute tick so a late tick doesn't skip an order; the in-process set below
 * stops the overlap from sending twice.
 */
const DEADLINE_WARNING_LEAD_MS = 2 * 60_000;
const DEADLINE_WARNING_WINDOW_MS = 75_000;
const DEADLINE_WARNING_BATCH_SIZE = 200;
/**
 * Order ids already warned by this process, with the deadline they were warned about. Pruned once
 * the deadline has passed, so it never holds more than a few minutes of orders. Not persisted: a
 * restart inside the 75 s slice can at worst repeat one warning, while a schema change or kv claim
 * for a best-effort nudge isn't worth it (same trade-off as sendNearTimeoutReminders).
 */
const warnedOrders = new Map();
/**
 * Pushes the managers of an order's branch (MANAGER and above — STAFF can't confirm; branch-aware
 * audience, so a manager scoped to other branches isn't told) roughly two minutes before the
 * confirmation sweep above would auto-cancel it. Once per order: the deadline must fall in a
 * window that only one tick sees, de-duplicated in-process for the overlap.
 *
 * Skips orders the CUSTOMER is deciding on (partial-fulfilment proposal awaiting their answer):
 * that deadline is theirs, and nothing the shop does would change it.
 */
async function sendConfirmationDeadlineWarnings(nowMs = Date.now()) {
    for (const [orderId, deadlineMs] of warnedOrders) {
        if (deadlineMs < nowMs) {
            warnedOrders.delete(orderId);
        }
    }
    let candidates;
    try {
        candidates = await prisma_1.prisma.salesOrder.findMany({
            where: {
                status: client_1.SalesOrderStatus.PENDING,
                confirmationDeadlineAt: {
                    gt: new Date(nowMs + DEADLINE_WARNING_LEAD_MS - DEADLINE_WARNING_WINDOW_MS),
                    lte: new Date(nowMs + DEADLINE_WARNING_LEAD_MS),
                },
            },
            select: {
                id: true,
                organizationId: true,
                branchId: true,
                orderNumber: true,
                deliveryAddress: true,
                photoItems: true,
                confirmationDeadlineAt: true,
            },
            orderBy: { confirmationDeadlineAt: "asc" },
            take: DEADLINE_WARNING_BATCH_SIZE,
        });
    }
    catch (error) {
        console.warn("[order-confirmation-sweep] Failed to query orders nearing their deadline — skipping warnings", error);
        return { warned: 0 };
    }
    let warned = 0;
    for (const order of candidates) {
        if (warnedOrders.has(order.id) || !order.confirmationDeadlineAt) {
            continue;
        }
        // The customer is deciding on the shop's prices: nothing for the shop to do.
        const photoState = (0, photoItems_1.parsePhotoItems)(order.photoItems)?.state;
        if (photoState === "AWAITING_CUSTOMER") {
            continue;
        }
        if ((0, partialFulfilment_1.parsePartialFulfilment)(order.deliveryAddress)?.state === "AWAITING_CUSTOMER") {
            continue;
        }
        warnedOrders.set(order.id, order.confirmationDeadlineAt.getTime());
        const minutesLeft = Math.max(1, Math.round((order.confirmationDeadlineAt.getTime() - nowMs) / 60_000));
        try {
            await (0, push_notification_service_1.sendPushToOrgStaff)(order.organizationId, {
                title: photoState === "AWAITING_SHOP" ? "Send your prices now" : "Confirm this order now",
                body: `Order #${order.orderNumber} will be cancelled automatically in about ${minutesLeft} minute${minutesLeft === 1 ? "" : "s"} unless you ${photoState === "AWAITING_SHOP" ? "price the photo items" : "confirm it"}.`,
                data: { salesOrderId: order.id, type: "confirmation_deadline" },
                channelId: "order_alert",
            }, { branchId: order.branchId, roles: roles_1.MANAGER_ROLES });
            warned += 1;
        }
        catch (error) {
            console.warn(`[order-confirmation-sweep] Failed to warn staff about order ${order.id}`, error);
        }
    }
    return { warned };
}
/** Test hook: forget which orders this process has already warned about. */
function resetConfirmationDeadlineWarnings() {
    warnedOrders.clear();
}
/** Halfway to the point where the customer may cancel an unpacked order (marketplace.service.ts). */
const UNPACKED_REMINDER_AFTER_MS = 15 * 60_000;
const unpackedReminded = new Map();
/**
 * The shop confirmed a customer's order and then forgot it: one push to the branch, 15 minutes
 * after confirming. Same one-tick window and in-process de-duplication as the warnings above.
 */
async function remindUnpackedOrders(nowMs = Date.now()) {
    for (const [orderId, at] of unpackedReminded) {
        if (at < nowMs - DEADLINE_WARNING_WINDOW_MS * 2)
            unpackedReminded.delete(orderId);
    }
    const due = nowMs - UNPACKED_REMINDER_AFTER_MS;
    let reminded = 0;
    try {
        const orders = await prisma_1.prisma.salesOrder.findMany({
            where: {
                status: client_1.SalesOrderStatus.CONFIRMED,
                externalOrderId: { not: null },
                // Orders for later have their own reminders (callShopsForLaterOrders).
                deliverFrom: null,
                confirmedAt: { gt: new Date(due - DEADLINE_WARNING_WINDOW_MS), lte: new Date(due) },
            },
            select: { id: true, organizationId: true, branchId: true, orderNumber: true, deliveryDelay: true },
            take: DEADLINE_WARNING_BATCH_SIZE,
        });
        for (const order of orders) {
            if (unpackedReminded.has(order.id))
                continue;
            // They said themselves that it takes longer.
            if (((0, roadReports_1.parseDelay)(order.deliveryDelay)?.until.getTime() ?? 0) > nowMs)
                continue;
            unpackedReminded.set(order.id, nowMs);
            await (0, push_notification_service_1.sendPushToOrgStaff)(order.organizationId, {
                title: "Is this order packed?",
                body: `Order #${order.orderNumber} was confirmed 15 minutes ago. Mark it ready when it's packed — after 30 minutes the customer can cancel.`,
                data: { salesOrderId: order.id },
                channelId: "order_alert",
            }, { branchId: order.branchId });
            reminded += 1;
        }
    }
    catch (error) {
        console.warn("[order-confirmation-sweep] Failed to remind shops about unpacked orders", error);
    }
    return { reminded };
}
const LATER_STATUSES = [client_1.SalesOrderStatus.PENDING, client_1.SalesOrderStatus.CONFIRMED, client_1.SalesOrderStatus.READY];
/**
 * "Order for later": tells the shop at the right moments. When it opens (the order came in while it
 * was closed), when it's time to pack, once more if it still isn't packed, and when a driver is due.
 * `shopCallAt` is moved on in the same statement that claims the call, so nothing is sent twice.
 */
async function callShopsForLaterOrders(now = Date.now()) {
    let called = 0;
    try {
        const due = await prisma_1.prisma.salesOrder.findMany({
            where: { shopCallAt: { lte: new Date(now) }, status: { in: LATER_STATUSES } },
            orderBy: { shopCallAt: "asc" },
            take: CONFIRMATION_SWEEP_BATCH_SIZE,
        });
        for (const order of due) {
            try {
                if (await callShop(order, now))
                    called += 1;
            }
            catch (error) {
                console.warn(`[order-confirmation-sweep] Failed to call the shop for order ${order.id}`, error);
            }
        }
    }
    catch (error) {
        console.warn("[order-confirmation-sweep] Failed to query orders for later", error);
    }
    return { called };
}
async function callShop(order, now) {
    const { deliverFrom, status } = order;
    const pending = status === client_1.SalesOrderStatus.PENDING;
    const answerBy = now + env_1.env.ORDER_CONFIRMATION_TIMEOUT_MINUTES * 60_000;
    const { count } = await prisma_1.prisma.salesOrder.updateMany({
        where: { id: order.id, status, shopCallAt: order.shopCallAt },
        data: {
            shopCallAt: deliverFrom && status !== client_1.SalesOrderStatus.READY ? (0, deliveryWindow_1.nextPackCall)(deliverFrom, now) : null,
            // The server may have been down at opening time: the shop still gets its time to answer.
            ...(pending && order.confirmationDeadlineAt && order.confirmationDeadlineAt.getTime() < answerBy
                ? { confirmationDeadlineAt: new Date(answerBy) }
                : {}),
        },
    });
    if (count === 0 || !deliverFrom)
        return false;
    if (status === client_1.SalesOrderStatus.READY) {
        if (order.assignedDriverId || (0, dispatch_service_1.getDispatchHold)(order.id))
            return false;
        if (order.driverDispatchMode === client_1.DriverDispatchMode.OWN_DRIVER) {
            await (0, sales_orders_service_1.notifyStaffOwnDriverNeeded)(order.organizationId, order, "TIME_TO_GO");
        }
        else {
            await (0, sales_orders_service_1.notifyStaffOfAutoAssignFailure)(order.organizationId, order);
        }
        return true;
    }
    if (pending) {
        // The customer has to answer first: nothing for the shop to do.
        const photos = (0, photoItems_1.parsePhotoItems)(order.photoItems)?.state;
        if (photos === "AWAITING_CUSTOMER" || (0, partialFulfilment_1.parsePartialFulfilment)(order.deliveryAddress)?.state === "AWAITING_CUSTOMER")
            return false;
    }
    else if (!(0, deliveryWindow_1.isPackTime)(deliverFrom, now)) {
        // Accepted before the shop opened: this was the opening call. The next one says "pack".
        return false;
    }
    const when = (0, deliveryWindow_1.windowText)(order, now);
    const late = !pending && (0, deliveryWindow_1.nextPackCall)(deliverFrom, now) === null;
    await (0, push_notification_service_1.sendPushToOrgStaff)(order.organizationId, {
        title: pending ? `New order for ${when}` : late ? "Is this order packed?" : "Time to pack an order",
        body: pending
            ? `Order #${order.orderNumber} is waiting for your answer. Please accept it now.`
            : late
                ? `The customer wants order #${order.orderNumber} ${when}. Mark it ready as soon as it's packed.`
                : `The customer wants order #${order.orderNumber} ${when}. Please pack it now.`,
        data: { salesOrderId: order.id },
        channelId: "order_alert",
    }, { branchId: order.branchId });
    return true;
}
/** Registers the every-minute sweep. Called once at server startup (see server.ts). */
function registerOrderConfirmationSweep() {
    (0, node_cron_1.schedule)("* * * * *", () => {
        // node-cron fires on the wall clock whether or not the previous tick has finished. Skipping
        // rather than queueing keeps two runs from selecting and racing the same overdue orders; the
        // batch the in-flight run is already working through covers them.
        if (sweepInFlight) {
            console.warn("[order-confirmation-sweep] Previous tick still running — skipping this one.");
            return;
        }
        sweepInFlight = true;
        // Defense in depth on top of the internal try/catch above — a scheduled job must never be
        // able to produce an unhandled rejection that takes the whole process down with it.
        (0, add_items_service_1.releaseExpiredAddItems)()
            .then(() => callShopsForLaterOrders())
            .then(() => sweepExpiredPendingOrders())
            .then(() => sendConfirmationDeadlineWarnings())
            .then(() => remindUnpackedOrders())
            .catch((error) => {
            console.warn("[order-confirmation-sweep] Unexpected error during sweep tick", error);
        })
            .finally(() => {
            sweepInFlight = false;
        });
    });
    console.log("[order-confirmation-sweep] Registered (runs every minute).");
}
