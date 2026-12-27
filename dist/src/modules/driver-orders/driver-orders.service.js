"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.DECLINE_REASONS_FROM_ROAD = exports.driverOrderInclude = void 0;
exports.serializeDriverOrder = serializeDriverOrder;
exports.findAssignedOrder = findAssignedOrder;
exports.listDriverOrders = listDriverOrders;
exports.getCurrentDriverTrip = getCurrentDriverTrip;
exports.arriveDriverOrder = arriveDriverOrder;
exports.findAcceptedAssignments = findAcceptedAssignments;
exports.resolveDriverAcceptance = resolveDriverAcceptance;
exports.acceptDriverOrder = acceptDriverOrder;
exports.pickupDriverOrder = pickupDriverOrder;
exports.deliverDriverOrder = deliverDriverOrder;
exports.couldNotDeliverDriverOrder = couldNotDeliverDriverOrder;
exports.declineDriverOrder = declineDriverOrder;
exports.updateDriverAvailability = updateDriverAvailability;
exports.updateDriverLocation = updateDriverLocation;
exports.getDriverAvailability = getDriverAvailability;
exports.forceDriverOffline = forceDriverOffline;
exports.sweepUnreachableOnlineDrivers = sweepUnreachableOnlineDrivers;
exports.releaseDriverPrePickupOrders = releaseDriverPrePickupOrders;
exports.notifyStaffOfSuspendedDriverDeliveries = notifyStaffOfSuspendedDriverDeliveries;
exports.registerDriverDeviceTokenForDriver = registerDriverDeviceTokenForDriver;
exports.listDriverOrderHistory = listDriverOrderHistory;
exports.getDriverEarningsSummary = getDriverEarningsSummary;
exports.getDriverPerformanceSummary = getDriverPerformanceSummary;
exports.sweepStaleDriverAssignments = sweepStaleDriverAssignments;
exports.findAcceptedTripIds = findAcceptedTripIds;
exports.countMissedOffers = countMissedOffers;
exports.expireUnacceptedOffers = expireUnacceptedOffers;
exports.sendNearTimeoutReminders = sendNearTimeoutReminders;
const goods_payments_ledger_1 = require("../goods-payments/goods-payments.ledger");
const goods_payments_messages_1 = require("../goods-payments/goods-payments.messages");
const goods_payments_rules_1 = require("../goods-payments/goods-payments.rules");
const dispatch_planner_1 = require("../dispatch/dispatch.planner");
const photoItems_1 = require("../../utils/photoItems");
const client_1 = require("@prisma/client");
const env_1 = require("../../config/env");
const prisma_1 = require("../../config/prisma");
const ApiError_1 = require("../../utils/ApiError");
const evidenceImage_1 = require("../../utils/evidenceImage");
const prismaErrors_1 = require("../../utils/prismaErrors");
const audit_service_1 = require("../audit/audit.service");
const order_event_webhook_service_1 = require("../../services/order-event-webhook.service");
const push_notification_service_1 = require("../../services/push-notification.service");
const device_tokens_service_1 = require("../../services/device-tokens.service");
const driver_client_caps_1 = require("./driver-client-caps");
const uploads_service_1 = require("../uploads/uploads.service");
const notifications_service_1 = require("../notifications/notifications.service");
const orderPayment_1 = require("../../utils/orderPayment");
const decimal_1 = require("../../utils/decimal");
const orderWeight_1 = require("../../utils/orderWeight");
const orderWishes_1 = require("../../utils/orderWishes");
const roadReports_1 = require("../../utils/roadReports");
const inventory_service_1 = require("../inventory/inventory.service");
const dispatch_service_1 = require("../dispatch/dispatch.service");
const could_not_deliver_reasons_1 = require("./could-not-deliver-reasons");
const sales_orders_service_1 = require("../sales-orders/sales-orders.service");
const licence_validity_1 = require("../driver-verification/licence-validity");
const driver_ratings_service_1 = require("../drivers/driver-ratings.service");
const shopTitle_1 = require("../../utils/shopTitle");
exports.driverOrderInclude = { items: true, branch: true, customer: true, organization: true, goodsPayments: true };
/** A payment for the assignment that runs now: earlier ones have a refund. */
const OPEN_GOODS_PAYMENT = { refundStatus: null };
const DRIVER_VISIBLE_STATUSES = [client_1.SalesOrderStatus.READY, client_1.SalesOrderStatus.OUT_FOR_DELIVERY];
function serializeDriverOrder(order) {
    return {
        id: order.id,
        orderNumber: order.orderNumber,
        status: order.status,
        notes: order.notes,
        // Set on a RETURNED order: why it couldn't be delivered.
        rejectionReason: order.rejectionReason,
        total: order.total,
        // Lets the driver clients tell cash-to-collect (UNPAID/PARTIAL) from prepaid (PAID) — was
        // omitted, so neither app could show a "Collect ₹X cash" prompt at the customer's door.
        paymentStatus: order.paymentStatus,
        // `total` above is GOODS value only. `amountToCollect` is what the driver must actually take
        // from the customer at the door — for a NearCart order that's the customer's full payable
        // amount incl. delivery fee minus discounts (COD), or 0 when prepaid online / paid at the
        // shop. `payment` (nullable: walk-in/phone orders and older pushes have none) carries the
        // method + breakdown behind it. Driver clients must show `amountToCollect`, never `total`.
        // See utils/orderPayment.ts for the exact rules.
        ...(0, orderPayment_1.buildOrderPaymentView)(order),
        // What the driver pays the shop for the goods, and where that stands. Null = the flow from before.
        goodsPayment: (0, goods_payments_rules_1.goodsPaymentView)(order, order.goodsPayments),
        // Distance-based driver fare for this specific delivery, computed at mark-ready time (see
        // computeDriverFare/markSalesOrderReady in sales-orders.service.ts). Both null for orders that
        // predate the feature or whose branch/deliveryAddress coordinates were missing — client apps
        // should treat a null driverDeliveryFee as "fare unavailable for this order", not zero.
        estimatedDistanceKm: order.estimatedDistanceKm,
        driverDeliveryFee: order.driverDeliveryFee != null ? Number(order.driverDeliveryFee) : null,
        organization: {
            id: order.organization.id,
            name: order.organization.name,
            phone: order.organization.phone,
        },
        branch: {
            id: order.branch.id,
            name: (0, shopTitle_1.shopTitle)({ name: order.branch.name, organization: order.organization }),
            phone: order.branch.phone,
            addressLine1: order.branch.addressLine1,
            addressLine2: order.branch.addressLine2,
            city: order.branch.city,
            state: order.branch.state,
            postalCode: order.branch.postalCode,
            // Pickup-point coordinates for the driver app's map screen — see Branch.latitude/longitude
            // doc comment. Nullable for branches that predate that column / never had it backfilled.
            latitude: order.branch.latitude,
            longitude: order.branch.longitude,
            // Cloudinary URL from the branch's compulsory shop-photo verification (see
            // Branch.shopPhotoUrl doc comment) — was captured on the shop-owner side but never
            // forwarded to either driver client, so both apps fell back to a generic building icon
            // regardless of whether a real photo existed. Nullable for branches that predate/skipped
            // verification.
            shopPhotoUrl: order.branch.shopPhotoUrl,
            // Set = the driver can pay this shop by UPI with one tap.
            upiId: order.branch.upiId,
        },
        customer: order.customer
            ? {
                name: order.customer.name,
                phone: order.customer.phone,
            }
            : null,
        // Structured `{ addressLine, latitude, longitude }` populated at bridge order-creation time
        // (see marketplace.service.ts createBridgedSalesOrder). Falls back to the customer's generic
        // address only for pre-migration rows where deliveryAddress is still null — the customer's
        // address can be stale/wrong for a repeat customer ordering somewhere new, so this fallback
        // is a courtesy for old data, not the primary source going forward.
        deliveryAddress: order.deliveryAddress ?? order.customer?.address ?? null,
        items: [
            ...order.items.map((item) => ({
                productName: item.productNameSnapshot,
                variantName: item.variantNameSnapshot,
                sku: item.skuSnapshot,
                quantity: item.quantity,
            })),
            // Accepted photo items are part of what the driver carries.
            ...((0, photoItems_1.parsePhotoItems)(order.photoItems)?.lines ?? [])
                .filter((line) => line.status === "ACCEPTED")
                .map((line) => ({
                productName: line.note || "Item from photo",
                variantName: "",
                sku: "",
                quantity: line.quantity,
            })),
        ],
        // About how heavy the bag is, so nobody turns up on a bicycle for 25 kg of rice.
        weightKg: (0, orderWeight_1.estimateWeightKg)(order.items),
        assignedAt: order.assignedAt,
        readyAt: order.readyAt,
        // The hour the customer chose. Null = as soon as possible.
        deliverFrom: order.deliverFrom,
        deliverUntil: order.deliverUntil,
        arrivedForPickupAt: order.arrivedForPickupAt,
        // What the driver reported on the road (driver-road.service.ts).
        arrivedForDropAt: order.arrivedForDropAt,
        // From here "customer not reachable" is accepted. Null = not at the door yet.
        unreachableFrom: order.arrivedForDropAt ? (0, roadReports_1.unreachableFrom)(order.arrivedForDropAt) : null,
        deliveryDelay: (0, roadReports_1.parseDelay)(order.deliveryDelay),
        pickupProblem: (0, roadReports_1.parsePickupProblem)(order.pickupProblem),
        customerPaidBy: order.customerPaidBy,
        pickedUpAt: order.pickedUpAt,
        deliveredAt: order.deliveredAt,
        ...(0, uploads_service_1.driverProofView)(order),
        pickupPackageProof: order.pickupPackageProof,
        pickupPackageProofRequired: order.assignmentPackageProofRequired ?? env_1.env.DRIVER_PICKUP_PACKAGE_PROOF_REQUIRED,
        // Pickup and delivery are refused without a photo — the clients ask for one first.
        photosRequired: order.assignmentPhotosRequired ?? env_1.env.DRIVER_PHOTOS_REQUIRED,
        // Delivery batching (2026-09-26). Orders sharing a deliveryTripId are one multi-stop trip —
        // see GET /driver/orders/trip for the ordered stop list. SAVER = customer accepted a slower,
        // shared delivery.
        deliveryTripId: order.deliveryTripId,
        deliverySpeed: order.deliverySpeed,
        // NEARCART = picked from the open pool (an unanswered or declined offer goes to another
        // driver); OWN_DRIVER = the shop chose this driver, and an unanswered or declined offer goes
        // back to the shop to choose again. Null for orders marked ready before the mode existed
        // (treated as NEARCART). Lets both driver clients word the offer countdown honestly.
        dispatchMode: order.driverDispatchMode ?? null,
    };
}
/** As long as their chat stays open: a forgotten bag, the wrong door. */
const CUSTOMER_KNOWN_AFTER_MS = 60 * 60_000;
/**
 * A driver must not be able to look up later who lives where, or ring them. The delivery stays in
 * the history without the customer's number, address, notes ("key under the mat") and door photo.
 */
function serializeFinishedOrder(order) {
    const view = serializeDriverOrder(order);
    if (order.deliveredAt && Date.now() - order.deliveredAt.getTime() < CUSTOMER_KNOWN_AFTER_MS)
        return view;
    return {
        ...view,
        notes: null,
        customer: view.customer && { name: view.customer.name.trim().split(/\s+/)[0], phone: null },
        deliveryAddress: "Address hidden after the delivery",
        deliveryProofPhotoUrl: null,
        deliveryProofPhotoUrls: [],
    };
}
async function findAssignedOrder(driverId, orderId) {
    const order = await prisma_1.prisma.salesOrder.findFirst({
        where: {
            id: orderId,
            assignedDriverId: driverId,
        },
        include: exports.driverOrderInclude,
    });
    if (!order) {
        throw ApiError_1.ApiError.notFound("Order not found or not assigned to you");
    }
    return order;
}
async function listDriverOrders(driverId) {
    const orders = await prisma_1.prisma.salesOrder.findMany({
        where: {
            assignedDriverId: driverId,
            status: { in: DRIVER_VISIBLE_STATUSES },
        },
        include: { ...exports.driverOrderInclude, deliveryTrip: { select: { stops: true } } },
        orderBy: {
            assignedAt: "asc",
        },
    });
    // On a multi-stop trip, list orders in the order the driver should act on them (position of the
    // order's next stop in the plan), so a client that shows "the first order" shows the right one.
    const nextStopIndex = (order) => {
        const stops = (0, dispatch_planner_1.parseTripStops)(order.deliveryTrip?.stops);
        const wanted = order.status === client_1.SalesOrderStatus.READY ? "PICKUP" : "DROP";
        const index = stops.findIndex((stop) => stop.kind === wanted && stop.orderIds.includes(order.id));
        return index === -1 ? Number.MAX_SAFE_INTEGER : index;
    };
    const ranked = orders
        .map((order, arrival) => ({ order, rank: nextStopIndex(order), arrival }))
        .sort((a, b) => a.rank - b.rank || a.arrival - b.arrival);
    const accepted = await findAcceptedAssignments(orders);
    // Offer expiry only applies to apps that send accepts (see expireUnacceptedOffers).
    const supportsAccept = await (0, driver_client_caps_1.driverSupportsAccept)(driverId);
    // Added to a trip the driver already took: a question of its own, with what it adds to the pay.
    const extraPay = new Map();
    if (supportsAccept) {
        const isOpenOffer = (order) => order.status === client_1.SalesOrderStatus.READY && !accepted.has(order.id) && !order.arrivedForPickupAt;
        for (const tripId of new Set(orders.filter(isOpenOffer).flatMap((order) => order.deliveryTripId ?? []))) {
            const onTrip = orders.filter((order) => order.deliveryTripId === tripId);
            const added = onTrip.filter(isOpenOffer).map((order) => order.id);
            if (added.length === onTrip.length)
                continue;
            const extra = await (0, dispatch_service_1.extraPayForAdded)(tripId, new Set(added));
            if (extra != null)
                added.forEach((id) => extraPay.set(id, extra));
        }
    }
    const offerExpiresAt = (order) => supportsAccept &&
        order.status === client_1.SalesOrderStatus.READY &&
        order.assignedAt &&
        !order.arrivedForPickupAt &&
        !accepted.has(order.id)
        ? new Date(order.assignedAt.getTime() + env_1.env.DRIVER_OFFER_TIMEOUT_SECONDS * 1000)
        : null;
    return ranked.map(({ order, rank }) => ({
        ...serializeDriverOrder(order),
        tripStopIndex: rank === Number.MAX_SAFE_INTEGER ? null : rank,
        // Still to pay to shops for everything on this order's trip: what the driver needs on them.
        cashNeeded: (0, goods_payments_rules_1.sumOwedAtPickup)(order.deliveryTripId ? orders.filter((other) => other.deliveryTripId === order.deliveryTripId) : [order]),
        // When the driver accepted this assignment (null = not yet / accepted before this existed).
        acceptedAt: accepted.get(order.id) ?? null,
        // When this unaccepted offer will be given to another driver; null = no deadline (accepted,
        // already at the shop, or an app that doesn't send accepts).
        offerExpiresAt: offerExpiresAt(order),
        // An order added to the trip the driver is already on: how much more the trip pays with it.
        // null = not an added order that waits for an answer.
        addedTripPay: extraPay.get(order.id) ?? null,
    }));
}
/**
 * GET /driver/orders/trip — the driver's current trip as an ordered list of stops, each with what
 * to do there (which orders to collect or hand over, where, whom to call). `null` when the driver
 * has no trip (no active orders, or only an order assigned by hand outside the trip system).
 */
async function getCurrentDriverTrip(driverId) {
    const trip = await prisma_1.prisma.deliveryTrip.findFirst({
        where: { driverId, status: "ACTIVE" },
        orderBy: { createdAt: "desc" },
        include: {
            orders: {
                where: { status: { in: DRIVER_VISIBLE_STATUSES }, assignedDriverId: driverId },
                include: exports.driverOrderInclude,
            },
        },
    });
    if (!trip || trip.orders.length === 0)
        return null;
    const byId = new Map(trip.orders.map((order) => [order.id, order]));
    const stops = (0, dispatch_planner_1.parseTripStops)(trip.stops)
        .map((stop) => {
        // A pickup stop only lists orders still waiting to be collected there; a drop only those
        // still to hand over. Orders that left the trip (cancelled/declined) are gone from both.
        const orders = stop.orderIds
            .map((id) => byId.get(id))
            .filter((order) => Boolean(order))
            .filter((order) => (stop.kind === "PICKUP" ? order.status === client_1.SalesOrderStatus.READY : true));
        if (orders.length === 0)
            return null;
        const first = orders[0];
        const address = first.deliveryAddress;
        const addressLine = typeof address === "object" && address !== null ? address.addressLine ?? null : null;
        const amountToCollect = stop.kind === "DROP"
            ? orders.reduce((sum, order) => sum + Number((0, orderPayment_1.buildOrderPaymentView)(order).amountToCollect ?? 0), 0)
            : 0;
        return {
            kind: stop.kind,
            latitude: stop.latitude,
            longitude: stop.longitude,
            orderIds: orders.map((order) => order.id),
            orderNumbers: orders.map((order) => order.orderNumber),
            title: stop.kind === "PICKUP" ? (0, shopTitle_1.shopTitle)({ name: first.branch.name, organization: first.organization }) : first.customer?.name ?? "Customer",
            phone: stop.kind === "PICKUP" ? first.branch.phone : first.customer?.phone ?? null,
            address: stop.kind === "PICKUP"
                ? [first.branch.addressLine1, first.branch.addressLine2, first.branch.city].filter(Boolean).join(", ")
                : addressLine,
            // Cash to collect at this drop, summed over its orders (0 when prepaid).
            amountToCollect,
            changeToBring: (0, orderWishes_1.changeToBring)(amountToCollect, orders.map((order) => (0, orderWishes_1.parseOrderWishes)(order.deliveryAddress)?.paysWith).find(Boolean)),
            // Still to pay to the shop at this pickup.
            goodsAmount: stop.kind === "PICKUP" ? (0, goods_payments_rules_1.sumOwedAtPickup)(orders) : 0,
        };
    })
        .filter((stop) => stop !== null);
    return {
        id: trip.id,
        routeKm: Math.round(trip.routeKm * 10) / 10,
        driverFare: Number(trip.driverFare),
        orderCount: trip.orders.length,
        cashNeeded: (0, goods_payments_rules_1.sumOwedAtPickup)(trip.orders),
        stops,
        orders: trip.orders.map((order) => serializeDriverOrder(order)),
    };
}
/**
 * POST /driver/orders/:id/arrived — new feature (2026-08-07 cross-app fix round, contract locked
 * against a client agent building the corresponding driver-app UI in parallel): the assigned
 * driver confirms they've physically reached the branch/pickup point, before pickup. Only valid
 * from READY (assigned, not yet picked up) and only once per order — a second call (or a call
 * before pickup precondition is met) is a clean 400, not silently ignored, so a retrying client
 * gets an unambiguous signal rather than looking like it worked twice.
 */
async function arriveDriverOrder(driverId, orderId) {
    const order = await findAssignedOrder(driverId, orderId);
    if (order.status !== client_1.SalesOrderStatus.READY) {
        throw ApiError_1.ApiError.badRequest("This order isn't waiting for pickup any more");
    }
    if (order.arrivedForPickupAt) {
        throw ApiError_1.ApiError.badRequest("The shop already knows you're there");
    }
    const updated = await prisma_1.prisma.$transaction(async (tx) => {
        // Same atomic-updateMany-then-conflict pattern as pickupDriverOrder/deliverDriverOrder above —
        // closes the same "two concurrent calls" race, plus doubles as the re-check against a
        // just-recorded arrival (arrivedForPickupAt: null in the WHERE) so two racing calls can't both
        // "succeed".
        const { count } = await tx.salesOrder.updateMany({
            where: {
                id: orderId,
                assignedDriverId: driverId,
                status: client_1.SalesOrderStatus.READY,
                arrivedForPickupAt: null,
            },
            data: {
                arrivedForPickupAt: new Date(),
            },
        });
        if (count === 0) {
            throw ApiError_1.ApiError.conflict("This order has just changed. Check it again");
        }
        const result = await tx.salesOrder.findUniqueOrThrow({
            where: { id: orderId },
            include: exports.driverOrderInclude,
        });
        await (0, audit_service_1.createAuditLog)(tx, {
            organizationId: order.organizationId,
            action: client_1.AuditAction.ORDER_DRIVER_ARRIVED,
            entityType: "SalesOrder",
            entityId: order.id,
            before: { arrivedForPickupAt: null },
            after: { arrivedForPickupAt: result.arrivedForPickupAt },
            meta: { driverId },
        });
        return result;
    });
    // Staff-facing alert, same record+push pattern as every other org-staff notification in this
    // codebase (see marketplace.service.ts's NEW_ORDER handling / sales-orders.service.ts's
    // notifyStaffOfAutoAssignFailure) — fire-and-forget, a failure here must never fail the arrival
    // update itself, which has already committed by this point.
    const title = "Driver arrived for pickup";
    const body = `Driver has arrived for pickup — Order #${updated.orderNumber}.`;
    const notificationData = { salesOrderId: updated.id, driverId };
    void (0, push_notification_service_1.sendPushToOrgStaff)(updated.organizationId, { title, body, data: notificationData, channelId: "order_alert" }, { branchId: updated.branchId }).catch((error) => {
        console.warn(`[driver-orders] Failed to push driver-arrived alert to org staff for order ${updated.id}`, error);
    });
    void (0, notifications_service_1.recordNotificationLog)(prisma_1.prisma, {
        organizationId: updated.organizationId,
        type: client_1.NotificationLogType.ORDER_DRIVER_ARRIVED,
        title,
        body,
        data: notificationData,
    }).catch((error) => {
        console.warn(`[driver-orders] Failed to record driver-arrived notification log for order ${updated.id}`, error);
    });
    return serializeDriverOrder(updated);
}
/**
 * Which of these assignments the driver has accepted — an ORDER_DRIVER_ACCEPT audit row by that
 * driver written after the order's current `assignedAt` (an older row belongs to an earlier
 * assignment of the same order, e.g. before a decline and re-dispatch).
 */
async function findAcceptedAssignments(orders) {
    const accepted = new Map();
    const assigned = orders.filter((order) => order.assignedDriverId && order.assignedAt);
    if (assigned.length === 0)
        return accepted;
    const earliest = new Date(Math.min(...assigned.map((order) => order.assignedAt.getTime())));
    const rows = await prisma_1.prisma.auditLog.findMany({
        where: {
            action: client_1.AuditAction.ORDER_DRIVER_ACCEPT,
            entityType: "SalesOrder",
            entityId: { in: assigned.map((order) => order.id) },
            createdAt: { gte: earliest },
        },
        select: { entityId: true, meta: true, createdAt: true },
    });
    const byId = new Map(assigned.map((order) => [order.id, order]));
    for (const row of rows) {
        const order = row.entityId ? byId.get(row.entityId) : undefined;
        if (!order || row.createdAt < order.assignedAt)
            continue;
        let meta = row.meta;
        if (typeof meta === "string") {
            try {
                meta = JSON.parse(meta);
            }
            catch {
                meta = null;
            }
        }
        const driverId = meta && typeof meta === "object" ? meta.driverId : null;
        if (driverId !== order.assignedDriverId)
            continue;
        const previous = accepted.get(order.id);
        if (!previous || row.createdAt < previous)
            accepted.set(order.id, row.createdAt);
    }
    return accepted;
}
/**
 * When the CURRENT driver took the order, for the shop's and the customer's "Finding a driver… /
 * X is on the way" line (2026-12-10 — both used to show the driver's name the moment an offer went
 * out, with nothing saying whether the driver had said yes). The ORDER_DRIVER_ACCEPT audit (see
 * findAcceptedAssignments); failing that, reaching the shop or picking up proves it too (drivers on
 * apps that predate the accept call never write the audit). Null = no driver, or an offer still
 * waiting for an answer. Keyed by order id.
 */
async function resolveDriverAcceptance(orders) {
    const accepted = await findAcceptedAssignments(orders);
    const result = new Map();
    for (const order of orders) {
        result.set(order.id, order.assignedDriverId ? accepted.get(order.id) ?? order.arrivedForPickupAt ?? order.pickedUpAt ?? null : null);
    }
    return result;
}
/**
 * POST /driver/orders/:id/accept — the driver took the offer ("I'm on my way"). Until 2026-12-09
 * accepting was purely client-side, so the server could not tell a driver riding to the shop from
 * one who never saw the order: the no-show watchdog took every assignment away after
 * DRIVER_ASSIGNMENT_STALE_MINUTES unless the driver had already reached the shop, and switched the
 * driver offline too. An accepted assignment now gets DRIVER_ACCEPTED_STALE_MINUTES instead.
 * Accepting one order of a multi-stop trip accepts the whole trip (the offer card shows the trip
 * as one). Idempotent.
 */
async function acceptDriverOrder(driverId, orderId) {
    const order = await findAssignedOrder(driverId, orderId);
    if (order.status !== client_1.SalesOrderStatus.READY) {
        throw ApiError_1.ApiError.badRequest(order.status === client_1.SalesOrderStatus.CANCELLED ? "This order was cancelled. You don't need to go." : "Only orders waiting for pickup can be accepted");
    }
    const orders = order.deliveryTripId
        ? await prisma_1.prisma.salesOrder.findMany({
            where: { deliveryTripId: order.deliveryTripId, assignedDriverId: driverId, status: client_1.SalesOrderStatus.READY },
            select: { id: true, organizationId: true, assignedDriverId: true, assignedAt: true, externalOrderId: true },
        })
        : [
            {
                id: order.id,
                organizationId: order.organizationId,
                assignedDriverId: order.assignedDriverId,
                assignedAt: order.assignedAt,
                externalOrderId: order.externalOrderId,
            },
        ];
    const already = await findAcceptedAssignments(orders);
    const now = new Date();
    const newlyAccepted = [];
    for (const item of orders) {
        if (already.has(item.id))
            continue;
        // One id per assignment: the driver app sends the accept from the offer card and again from the
        // delivery screen it opens, a few ms apart, so both can get past the read above. Only the first
        // can write this row — the customer used to get "X is on the way" twice (2026-12-19).
        try {
            await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
                id: item.assignedAt ? `accept_${item.id}_${driverId}_${item.assignedAt.getTime()}` : undefined,
                organizationId: item.organizationId,
                action: client_1.AuditAction.ORDER_DRIVER_ACCEPT,
                entityType: "SalesOrder",
                entityId: item.id,
                meta: { driverId, tripId: order.deliveryTripId },
            });
        }
        catch (error) {
            if ((0, prismaErrors_1.isUniqueConstraintError)(error))
                continue;
            throw error;
        }
        newlyAccepted.push(item);
    }
    // Tell NearCart, so the customer's "Finding a driver…" turns into "X is on the way" (2026-12-10).
    // Only on a first accept — a repeated (idempotent) call changes nothing the customer would see.
    const bridged = newlyAccepted.filter((item) => item.externalOrderId);
    if (bridged.length > 0) {
        const driver = await prisma_1.prisma.driver.findUnique({
            where: { id: driverId },
            select: { fullName: true, phone: true, vehicleType: true },
        });
        for (const item of bridged) {
            void (0, order_event_webhook_service_1.notifyOrderEvent)({
                externalOrderId: item.externalOrderId,
                status: client_1.SalesOrderStatus.READY,
                eventType: "DRIVER_ACCEPTED",
                assignedDriver: driver,
                driverAcceptedAt: now.toISOString(),
            });
        }
    }
    return {
        acceptedOrderIds: orders.map((item) => item.id),
        acceptedAt: already.get(order.id) ?? now,
    };
}
/** Uploads every photo of one step, or none: if one fails, the ones that got through are removed. */
async function uploadDriverPhotos(orderId, kind, photos) {
    const normalized = [];
    // Decode one at a time to bound memory and finish validation before sending any file.
    for (const photo of photos)
        normalized.push(await (0, evidenceImage_1.normalizeEvidenceImage)(photo.buffer));
    const results = await Promise.allSettled(normalized.map((fileBuffer, index) => (0, uploads_service_1.uploadImageToCloudinary)({
        fileBuffer,
        originalFilename: `proof-${index + 1}.jpg`,
        scope: "general",
        ownerId: orderId,
        driverProof: env_1.env.DRIVER_PROOF_PRIVATE_STORAGE ? kind : undefined,
    })));
    const urls = results.flatMap((result) => (result.status === "fulfilled" ? [result.value.url] : []));
    const failed = results.find((result) => result.status === "rejected");
    if (failed) {
        void Promise.allSettled(urls.map((url) => (0, uploads_service_1.deleteCloudinaryImage)(url)));
        throw failed.reason;
    }
    return urls;
}
/**
 * Photos are uploaded before the transaction: an external call must not hold it open, and a failed
 * upload leaves the order where it was. Pickup and delivery both answer a repeated call (the app's
 * retry after a lost reply) with the finished order instead of an error.
 */
async function pickupDriverOrder(driverId, orderId, photos = [], proof) {
    const order = await findAssignedOrder(driverId, orderId);
    if (proof && order.assignedAt?.getTime() !== new Date(proof.expectedAssignedAt).getTime()) {
        throw ApiError_1.ApiError.conflict("The pickup assignment changed. Refresh this order.", { code: "STALE_ASSIGNMENT" });
    }
    if (order.status === client_1.SalesOrderStatus.OUT_FOR_DELIVERY) {
        return serializeDriverOrder(order);
    }
    if (order.status !== client_1.SalesOrderStatus.READY) {
        throw ApiError_1.ApiError.badRequest("This order can't be picked up now. It may be cancelled or already picked up");
    }
    (0, goods_payments_rules_1.assertGoodsPaid)(order, order.goodsPayments);
    if (!proof && (order.assignmentPackageProofRequired ?? env_1.env.DRIVER_PICKUP_PACKAGE_PROOF_REQUIRED)) {
        throw ApiError_1.ApiError.badRequest("Record the package count and photos before pickup. Update your app if this option is missing.", {
            code: "PICKUP_PROOF_REQUIRED",
        });
    }
    if (proof) {
        const numbers = new Set(proof.packages.map(({ number }) => number));
        if (proof.packages.length !== proof.packageCount || numbers.size !== proof.packageCount ||
            proof.packages.some(({ number, photoIndexes }) => number > proof.packageCount || photoIndexes.some((index) => index >= photos.length))) {
            throw ApiError_1.ApiError.badRequest("Add at least one photo for every package before confirming pickup.", { code: "PICKUP_PROOF_INCOMPLETE" });
        }
    }
    if (photos.length === 0 && (order.assignmentPhotosRequired ?? env_1.env.DRIVER_PHOTOS_REQUIRED)) {
        throw ApiError_1.ApiError.badRequest("Take a photo of the packed order first. If you can't see the camera, update your app.");
    }
    const pickupPhotoUrls = await uploadDriverPhotos(order.id, "pickup", photos);
    const updated = await prisma_1.prisma.$transaction(async (tx) => {
        // Guard against two concurrent pickup calls for the same order (e.g. a flaky mobile client
        // retrying the request): the WHERE clause's status + assignedDriverId checks are evaluated
        // atomically as part of the single UPDATE statement (true on SQLite/libSQL just as it was on
        // Postgres pre-migration — see sales-orders.service.ts's assignDriverToSalesOrder for the
        // fuller writeup of why a single atomic UPDATE, not a row lock, is what actually closes this
        // race on this engine), so only the first caller can win.
        const { count } = await tx.salesOrder.updateMany({
            where: { id: orderId, assignedDriverId: driverId, assignedAt: order.assignedAt, status: client_1.SalesOrderStatus.READY },
            data: {
                status: client_1.SalesOrderStatus.OUT_FOR_DELIVERY,
                pickedUpAt: new Date(),
                ...(proof && { pickupPackageProof: { packageCount: proof.packageCount, packages: proof.packages } }),
                ...(pickupPhotoUrls.length > 0
                    ? { pickupPhotoUrl: pickupPhotoUrls[0], pickupPhotoUrls, pickupPhotoAt: new Date() }
                    : {}),
            },
        });
        if (count === 0) {
            return null;
        }
        let result = await tx.salesOrder.findUniqueOrThrow({
            where: { id: orderId },
            include: exports.driverOrderInclude,
        });
        // The shop may have said "not received" while the photos were uploading.
        (0, goods_payments_rules_1.assertGoodsPaid)({ ...result, status: client_1.SalesOrderStatus.READY }, result.goodsPayments);
        if (!env_1.env.DRIVER_GOODS_PAYMENT_ENABLED &&
            result.goodsPaymentMode === client_1.GoodsPaymentMode.AT_PICKUP &&
            !(0, goods_payments_rules_1.currentGoodsPayment)(result, result.goodsPayments)) {
            // Switched off since the driver was assigned: nobody paid, so this is a delivery like before.
            result = await tx.salesOrder.update({ where: { id: orderId }, data: { goodsPaymentMode: null }, include: exports.driverOrderInclude });
        }
        await (0, audit_service_1.createAuditLog)(tx, {
            organizationId: order.organizationId,
            action: client_1.AuditAction.ORDER_PICKUP,
            entityType: "SalesOrder",
            entityId: order.id,
            before: { status: order.status },
            after: { status: result.status, pickedUpAt: result.pickedUpAt },
            meta: { driverId },
        });
        return result;
    }).catch(async (error) => {
        // Refused, so rolled back: these photos belong to nothing.
        if (error instanceof ApiError_1.ApiError)
            await Promise.allSettled(pickupPhotoUrls.map((url) => (0, uploads_service_1.deleteCloudinaryImage)(url)));
        throw error;
    });
    if (!updated) {
        await Promise.allSettled(pickupPhotoUrls.map((url) => (0, uploads_service_1.deleteCloudinaryImage)(url)));
        // The app sent it again while the first call was still storing the photos, and that one won.
        const now = await findAssignedOrder(driverId, orderId);
        if (now.status === client_1.SalesOrderStatus.OUT_FOR_DELIVERY && now.assignedAt?.getTime() === order.assignedAt?.getTime())
            return serializeDriverOrder(now);
        throw ApiError_1.ApiError.conflict("Order or assignment changed while the pickup photos were uploading");
    }
    if (updated.externalOrderId) {
        void (0, order_event_webhook_service_1.notifyOrderEvent)({
            externalOrderId: updated.externalOrderId,
            status: updated.status,
            eventType: "OUT_FOR_DELIVERY",
        });
    }
    void (0, dispatch_service_1.refreshTrip)(updated.deliveryTripId);
    return serializeDriverOrder(updated);
}
async function deliverDriverOrder(driverId, orderId, photos = [], details = {}) {
    const order = await findAssignedOrder(driverId, orderId);
    if (order.status === client_1.SalesOrderStatus.DELIVERED) {
        return serializeDriverOrder(order);
    }
    if (order.status !== client_1.SalesOrderStatus.OUT_FOR_DELIVERY) {
        throw ApiError_1.ApiError.badRequest("This order isn't on its way. Pick it up first, or check if it was cancelled");
    }
    if (photos.length === 0 && (order.assignmentPhotosRequired ?? env_1.env.DRIVER_PHOTOS_REQUIRED)) {
        throw ApiError_1.ApiError.badRequest("Take a photo of the order at the customer's door first.");
    }
    const deliveryProofPhotoUrls = await uploadDriverPhotos(order.id, "delivery", photos);
    const updated = await prisma_1.prisma.$transaction(async (tx) => {
        // Guard against two concurrent deliver calls for the same order — see pickupDriverOrder
        // above for the same pattern/rationale.
        const { count } = await tx.salesOrder.updateMany({
            where: { id: orderId, assignedDriverId: driverId, assignedAt: order.assignedAt, status: client_1.SalesOrderStatus.OUT_FOR_DELIVERY },
            data: {
                status: client_1.SalesOrderStatus.DELIVERED,
                deliveredAt: new Date(),
                ...(details.at ? { deliveredDistanceM: (0, roadReports_1.distanceToDropM)(order.deliveryAddress, details.at) } : {}),
                ...(details.paidBy && (0, orderPayment_1.computeAmountToCollect)(order) > 0 ? { customerPaidBy: details.paidBy } : {}),
                // Cash on delivery: the driver just took the money — see isSettledOnDelivery.
                ...((0, orderPayment_1.isSettledOnDelivery)(order) ? { paymentStatus: client_1.PaymentStatus.PAID } : {}),
                ...(order.goodsPaymentMode ? { driverCollectedAmount: (0, decimal_1.toDecimal)((0, orderPayment_1.computeAmountToCollect)(order)) } : {}),
                ...(deliveryProofPhotoUrls.length > 0
                    ? { deliveryProofPhotoUrl: deliveryProofPhotoUrls[0], deliveryProofPhotoUrls, deliveryProofPhotoAt: new Date() }
                    : {}),
            },
        });
        if (count === 0) {
            return null;
        }
        if (order.goodsPaymentMode)
            await (0, goods_payments_ledger_1.recordOwedAfterDelivery)(tx, order);
        const result = await tx.salesOrder.findUniqueOrThrow({
            where: { id: orderId },
            include: exports.driverOrderInclude,
        });
        await (0, audit_service_1.createAuditLog)(tx, {
            organizationId: order.organizationId,
            action: client_1.AuditAction.ORDER_DELIVER,
            entityType: "SalesOrder",
            entityId: order.id,
            before: { status: order.status },
            after: { status: result.status, deliveredAt: result.deliveredAt },
            meta: { driverId },
        });
        return result;
    });
    if (!updated) {
        await Promise.allSettled(deliveryProofPhotoUrls.map((url) => (0, uploads_service_1.deleteCloudinaryImage)(url)));
        const now = await findAssignedOrder(driverId, orderId);
        if (now.status === client_1.SalesOrderStatus.DELIVERED && now.assignedAt?.getTime() === order.assignedAt?.getTime())
            return serializeDriverOrder(now);
        throw ApiError_1.ApiError.conflict("Order or assignment changed while the delivery photos were uploading");
    }
    if (updated.externalOrderId) {
        void (0, order_event_webhook_service_1.notifyOrderEvent)({
            externalOrderId: updated.externalOrderId,
            status: updated.status,
            eventType: "DELIVERED",
            deliveredAt: updated.deliveredAt?.toISOString(),
            // See NotifyOrderEventInput's doc comment — lets NearCart show the same delivery-proof
            // photo shop staff see, when the driver attached one.
            deliveryProofPhotoUrl: updated.deliveryProofPhotoUrl,
            deliveryProofPhotoUrls: updated.deliveryProofPhotoUrls ?? undefined,
        });
    }
    // Audit fix 2026-09-26: a driver finishing a delivery never triggered any matching, so an order
    // that went READY while every driver was busy sat unassigned until someone toggled online. Close
    // or re-plan the trip, then let the dispatcher use the freed capacity.
    void (0, dispatch_service_1.refreshTrip)(updated.deliveryTripId).then(() => (0, dispatch_service_1.runDispatch)("driver-delivered"));
    return serializeDriverOrder(updated);
}
/**
 * POST /driver/orders/:id/could-not-deliver — the driver was at the door but nobody could take the
 * order. OUT_FOR_DELIVERY -> RETURNED in one step: the goods go back into the shop's stock, no
 * money is due, the shop and the customer are told, and the driver keeps the trip's fare.
 * `deliveredAt` is set as the time the driver's job ended — history and earnings are dated by it;
 * everything that means "the customer got it" goes by status.
 */
async function couldNotDeliverDriverOrder(driverId, orderId, reasonCode) {
    const order = await findAssignedOrder(driverId, orderId);
    // The app's retry of a call whose answer got lost.
    if (order.status === client_1.SalesOrderStatus.RETURNED) {
        return serializeDriverOrder(order);
    }
    if (order.status !== client_1.SalesOrderStatus.OUT_FOR_DELIVERY) {
        throw ApiError_1.ApiError.badRequest("Only an order you have picked up can be returned to the shop");
    }
    if (reasonCode === "CUSTOMER_UNREACHABLE" && order.arrivedForDropAt) {
        const from = (0, roadReports_1.unreachableFrom)(order.arrivedForDropAt);
        if (from.getTime() > Date.now()) {
            throw ApiError_1.ApiError.badRequest(`The customer knows you're at the door. Call again and wait until ${(0, roadReports_1.formatClock)(from)}`, {
                code: "WAIT_FOR_CUSTOMER",
                unreachableFrom: from.toISOString(),
            });
        }
    }
    const reason = could_not_deliver_reasons_1.COULD_NOT_DELIVER_REASONS[reasonCode];
    let refunds = [];
    const updated = await (0, inventory_service_1.runStockTransaction)(async (tx) => {
        const { count } = await tx.salesOrder.updateMany({
            where: { id: orderId, assignedDriverId: driverId, status: client_1.SalesOrderStatus.OUT_FOR_DELIVERY },
            data: { status: client_1.SalesOrderStatus.RETURNED, rejectionReason: reason, deliveredAt: new Date() },
        });
        if (count === 0) {
            throw ApiError_1.ApiError.conflict("This order has already been closed");
        }
        refunds = await (0, goods_payments_ledger_1.openGoodsRefunds)(tx, driverId, [order], client_1.GoodsRefundReason.NOT_DELIVERED);
        const result = await tx.salesOrder.findUniqueOrThrow({
            where: { id: orderId },
            include: { ...exports.driverOrderInclude, items: { include: { variant: true } } },
        });
        await (0, sales_orders_service_1.returnOrderStock)(tx, {
            organizationId: order.organizationId,
            order: result,
            actorUserId: null,
            note: `Not delivered: ${reason}`,
        });
        await (0, audit_service_1.createAuditLog)(tx, {
            organizationId: order.organizationId,
            action: client_1.AuditAction.UPDATE,
            entityType: "SalesOrder",
            entityId: order.id,
            before: { status: order.status },
            after: { status: result.status, rejectionReason: reason },
            meta: { driverId, event: "COULD_NOT_DELIVER", reason: reasonCode },
        });
        return result;
    }, { maxWait: 10_000, timeout: 20_000 });
    if (updated.externalOrderId) {
        void (0, order_event_webhook_service_1.notifyOrderEvent)({
            externalOrderId: updated.externalOrderId,
            status: updated.status,
            eventType: "DELIVERY_FAILED",
            rejectionReason: reason,
            failureCode: reasonCode,
        });
    }
    void (0, goods_payments_ledger_1.tellAboutRefunds)(refunds);
    const driver = await prisma_1.prisma.driver.findUnique({ where: { id: driverId }, select: { fullName: true } });
    const title = `Order #${order.orderNumber} is coming back`;
    const body = `${driver?.fullName ?? "The driver"} couldn't deliver it: ${reason.toLowerCase()}. The items were added back to your stock.`;
    const data = { salesOrderId: order.id, reason: "COULD_NOT_DELIVER" };
    void (0, push_notification_service_1.sendPushToOrgStaff)(order.organizationId, { title, body, data, channelId: "order_alert" }, { branchId: order.branchId }).catch((error) => console.warn(`[driver-orders] Failed to push returned-order alert for order ${order.id}`, error));
    void (0, notifications_service_1.recordNotificationLog)(prisma_1.prisma, {
        organizationId: order.organizationId,
        type: client_1.NotificationLogType.ORDER_CUSTOMER_CANCELLED,
        title,
        body,
        data,
    }).catch((error) => console.warn(`[driver-orders] Failed to record returned-order alert for order ${order.id}`, error));
    void (0, dispatch_service_1.refreshTrip)(updated.deliveryTripId).then(() => (0, dispatch_service_1.runDispatch)("driver-returned"));
    if (reasonCode === "VEHICLE_PROBLEM") {
        void forceDriverOffline(driverId, "You won't get new orders while your vehicle is broken. Go online again when it runs.").catch(() => undefined);
    }
    return serializeDriverOrder(updated);
}
/** Why a driver gives back an order that was already theirs. Only for the record: none counts against them. */
exports.DECLINE_REASONS_FROM_ROAD = ["SHOP_NOT_READY", "VEHICLE_PROBLEM"];
async function declineDriverOrder(driverId, orderId, options = {}) {
    const order = await findAssignedOrder(driverId, orderId);
    // The app's offer countdown ran out (decline body `{ reason: "TIMEOUT" }`): a missed offer, not
    // a decision — counted towards DRIVER_MISSED_OFFER_LIMIT. Manual declines are not.
    const missedOffer = options.reason === "TIMEOUT";
    if (order.status !== client_1.SalesOrderStatus.READY) {
        throw ApiError_1.ApiError.badRequest("This order can't be given back any more");
    }
    const kept = await keptOnTrip(order, driverId);
    const declinedByDriverIds = Array.from(new Set([...(0, sales_orders_service_1.parseDeclinedDriverIds)(order.declinedByDriverIds), driverId]));
    let refunds = [];
    const updated = await prisma_1.prisma.$transaction(async (tx) => {
        const { count } = await tx.salesOrder.updateMany({
            where: { id: orderId, assignedDriverId: driverId, status: client_1.SalesOrderStatus.READY },
            data: {
                assignedDriverId: null,
                assignedById: null,
                assignedAt: null,
                // The arrival belonged to the driver being removed. Left set, the shop's timeline kept
                // showing "Driver at your shop" with no driver assigned, and the NEXT driver's own
                // arrival was swallowed by markArrivedForPickup's already-arrived no-op (found on-device
                // 2026-09-20).
                arrivedForPickupAt: null,
                pickupProblem: client_1.Prisma.DbNull,
                deliveryDelay: client_1.Prisma.DbNull,
                deliveryTripId: null,
                declinedByDriverIds,
            },
        });
        if (count === 0) {
            throw ApiError_1.ApiError.conflict("This order isn't yours any more");
        }
        refunds = await (0, goods_payments_ledger_1.openGoodsRefunds)(tx, driverId, [order], client_1.GoodsRefundReason.DRIVER_CHANGED);
        const result = await tx.salesOrder.findUniqueOrThrow({
            where: { id: orderId },
            include: exports.driverOrderInclude,
        });
        await (0, audit_service_1.createAuditLog)(tx, {
            organizationId: order.organizationId,
            action: client_1.AuditAction.ORDER_DRIVER_DECLINE,
            entityType: "SalesOrder",
            entityId: order.id,
            before: { status: order.status, assignedDriverId: driverId },
            after: { status: result.status, assignedDriverId: null },
            meta: {
                driverId, declinedByDriverIds,
                ...(missedOffer ? { reason: MISSED_OFFER_REASON_CLIENT } : options.reason ? { reason: options.reason } : {}),
                ...(kept.size > 0 ? { addedToTrip: order.deliveryTripId } : {}),
            },
        });
        return result;
    });
    void (0, goods_payments_ledger_1.tellAboutRefunds)(refunds);
    if (missedOffer) {
        await enforceMissedOfferLimit(driverId);
    }
    if (options.reason === "VEHICLE_PROBLEM") {
        // Before anything is dispatched again, or the next order would come to a broken bike.
        await forceDriverOffline(driverId, "You won't get new orders while your vehicle is broken. Go online again when it runs.").catch(() => undefined);
    }
    // The shop chose its own driver for this order: never auto-reassign — the shop picks again.
    if (updated.driverDispatchMode === client_1.DriverDispatchMode.OWN_DRIVER) {
        if (updated.externalOrderId) {
            void (0, order_event_webhook_service_1.notifyOrderEvent)({
                externalOrderId: updated.externalOrderId,
                status: updated.status,
                eventType: "DRIVER_UNASSIGNED",
            });
        }
        const decliner = await prisma_1.prisma.driver.findUnique({ where: { id: driverId }, select: { fullName: true } });
        void (0, sales_orders_service_1.notifyStaffOwnDriverNeeded)(updated.organizationId, updated, "DECLINED", decliner?.fullName);
        return serializeDriverOrder(updated);
    }
    // Delivery batching: declining one stop of a trip nothing has been collected on gives up the
    // whole trip (a basket must not end up split between this driver and another), except when it was
    // only added to a trip they had taken (see keptOnTrip). Then the dispatcher re-plans everything
    // that is now waiting, this driver excluded via decline history.
    await (0, dispatch_service_1.releaseTripSiblings)(order.deliveryTripId, driverId, options.reason === goods_payments_rules_1.NOT_ENOUGH_CASH ? goods_payments_rules_1.NOT_ENOUGH_CASH : "DECLINED", kept);
    await (0, dispatch_service_1.runDispatch)("driver-declined");
    const afterDispatch = await prisma_1.prisma.salesOrder.findUniqueOrThrow({
        where: { id: updated.id },
        include: exports.driverOrderInclude,
    });
    if (afterDispatch.assignedDriverId || afterDispatch.status !== client_1.SalesOrderStatus.READY) {
        return serializeDriverOrder(afterDispatch);
    }
    // No replacement driver found (or re-assignment attempt failed) — the order is back to
    // unassigned READY. Without this, NearCart never learns the assignment was reversed and keeps
    // showing the declining driver's stale name/phone on the order until some later event
    // overwrites it (see the matching DRIVER_UNASSIGNED branch added to NearCart's
    // applyInventoryOrderEvent). Fire-and-forget, same resilience posture as every other call here.
    if (updated.externalOrderId) {
        void (0, order_event_webhook_service_1.notifyOrderEvent)({
            externalOrderId: updated.externalOrderId,
            status: updated.status,
            eventType: "DRIVER_UNASSIGNED",
        });
    }
    // Bug fixed 2026-08-08 (bug-hunt sweep): this fallthrough — a decline whose re-match also found
    // no replacement driver — used to leave the order READY-and-unassigned with zero staff-facing
    // trace, same blind spot `notifyStaffOfAutoAssignFailure` was written to close for
    // `markSalesOrderReady`'s auto-assign path (see sales-orders.service.ts). That fix never got
    // wired up here even though a decline landing an order back in this exact state is arguably more
    // common in practice than the ready-time case. Same best-effort/never-throws posture as every
    // other call site — this must never turn a successful decline into an error response.
    if (options.reason === goods_payments_rules_1.NOT_ENOUGH_CASH && updated.goodsPaymentMode === client_1.GoodsPaymentMode.AT_PICKUP) {
        (0, goods_payments_messages_1.tellShopNoCash)(updated);
    }
    else {
        void (0, sales_orders_service_1.notifyStaffOfAutoAssignFailure)(updated.organizationId, updated);
    }
    return serializeDriverOrder(updated);
}
/**
 * Toggles a driver's own "online/offline" availability for nearest-free-driver auto-assignment
 * (see sales-orders.service.ts's findNearestFreeDriver). Going offline does NOT unassign any
 * order already in progress — it only takes the driver out of consideration for *future*
 * auto-matches.
 *
 * Fix (2026-08-07, E2E_SCENARIOS_FAILURE_EDGECASES.md C4): coming back online used to be a pure
 * no-op beyond the flag flip itself — any order that went READY while this driver (and every
 * other driver) was offline stayed unassigned forever unless a manager manually intervened, even
 * after a driver who could have taken it came back online. Now, on a false -> true transition
 * only, best-effort tries to match this driver to the single nearest eligible unassigned READY
 * order (see `findNearestUnassignedOrderForDriver`) — same fire-and-forget resilience posture as
 * every other auto-assign call site in this file: a failure here must never turn a successful
 * availability update into an error response.
 */
async function updateDriverAvailability(driverId, isAvailableForAssignment) {
    if (isAvailableForAssignment) {
        const licence = (0, licence_validity_1.licenceState)(await prisma_1.prisma.driver.findUniqueOrThrow({ where: { id: driverId }, select: { vehicleType: true, licenseExpiry: true } }));
        if (licence?.ended)
            throw ApiError_1.ApiError.conflict((0, licence_validity_1.licenceEndedMessage)(licence.endsOn), { code: "LICENCE_ENDED" });
    }
    const updated = await prisma_1.prisma.driver.update({
        where: { id: driverId },
        data: { isAvailableForAssignment },
        select: {
            id: true,
            isAvailableForAssignment: true,
            lastKnownLatitude: true,
            lastKnownLongitude: true,
            lastLocationAt: true,
        },
    });
    // Bug found live 2026-08-09 (companion to the same fix in findNearestFreeDriver): a driver
    // toggling back online after their location ping went stale (app was dead/backgrounded for a
    // while, then they flip the switch without a fresh GPS fix landing first) used to still get
    // matched here off whatever coordinates were last recorded, however old. Skip the auto-match
    // attempt entirely when the location itself is stale — the driver stays online and eligible for
    // ordinary matching the moment their next location ping lands, same as any other online driver.
    const isLocationFresh = updated.lastLocationAt != null &&
        updated.lastLocationAt.getTime() >= Date.now() - env_1.env.DRIVER_LOCATION_STALE_MINUTES * 60_000;
    if (isAvailableForAssignment &&
        isLocationFresh &&
        updated.lastKnownLatitude != null &&
        updated.lastKnownLongitude != null) {
        // The dispatcher considers every waiting order (not just the nearest one) and may give this
        // driver a basket or stacked trip. Fire-and-forget: never fails the toggle itself.
        void (0, dispatch_service_1.runDispatch)("driver-online");
    }
    return { id: updated.id, isAvailableForAssignment: updated.isAvailableForAssignment };
}
/**
 * Records a driver's current position for nearest-free-driver matching. Reported only while the
 * driver is toggled online: by the app's foreground ping (about once a minute while open) and,
 * since 2026-12-09, by its background location task (every 30–60 s while online, with an Android
 * foreground-service notification — owner decision, Swiggy-style), so a locked phone stays
 * matchable. sweepUnreachableOnlineDrivers remains the safety net for phones that go quiet anyway.
 */
async function updateDriverLocation(driverId, latitude, longitude) {
    return prisma_1.prisma.driver.update({
        where: { id: driverId },
        data: {
            lastKnownLatitude: latitude,
            lastKnownLongitude: longitude,
            lastLocationAt: new Date(),
        },
        select: { id: true, lastKnownLatitude: true, lastKnownLongitude: true, lastLocationAt: true },
    });
}
/**
 * The server's view of this driver's online state. The app used to trust only its own cached copy
 * from login, so a driver switched offline server-side (logout elsewhere, a missed order, a long
 * silence — see sweepUnreachableOnlineDrivers) still saw "You're online" and waited for nothing.
 */
async function getDriverAvailability(driverId) {
    const driver = await prisma_1.prisma.driver.findUniqueOrThrow({
        where: { id: driverId },
        select: { isAvailableForAssignment: true, lastLocationAt: true },
    });
    const isLocationFresh = driver.lastLocationAt != null &&
        driver.lastLocationAt.getTime() >= Date.now() - env_1.env.DRIVER_LOCATION_STALE_MINUTES * 60_000;
    return {
        isAvailableForAssignment: driver.isAvailableForAssignment,
        lastLocationAt: driver.lastLocationAt,
        // Online but not matchable: dispatch skips drivers without a fresh location.
        isMatchable: driver.isAvailableForAssignment && isLocationFresh,
    };
}
/**
 * Takes a driver offline on the server's initiative and tells them why. Only flips a driver who
 * is still online, so a repeat call (or a driver who already went offline) sends nothing.
 */
async function forceDriverOffline(driverId, body) {
    const { count } = await prisma_1.prisma.driver.updateMany({
        where: { id: driverId, isAvailableForAssignment: true },
        data: { isAvailableForAssignment: false },
    });
    if (count === 0)
        return false;
    void (0, push_notification_service_1.sendPushToDriver)(driverId, {
        title: "You're offline now",
        body,
        data: { type: "DRIVER_SET_OFFLINE" },
        channelId: "order_alert",
    }).catch(() => undefined);
    return true;
}
/**
 * Online drivers whose phone has gone quiet are switched offline. Older app builds only report
 * location while open, so a locked/killed phone stops pinging; dispatch then skips the driver after
 * DRIVER_LOCATION_STALE_MINUTES while their app still says "online" — found on-device 2026-12-09.
 * Newer builds keep reporting in the background while online (NearCart-Driver
 * lib/background-location.ts); this sweep stays as the safety net for phones that go quiet anyway
 * (permission denied, phone off, OS killed the service).
 * Drivers with an order in hand are left alone: they are working, and going offline would not
 * release the order anyway.
 */
async function sweepUnreachableOnlineDrivers() {
    const cutoff = new Date(Date.now() - env_1.env.DRIVER_AUTO_OFFLINE_MINUTES * 60_000);
    let wentOffline = 0;
    try {
        const quiet = await prisma_1.prisma.driver.findMany({
            where: {
                isAvailableForAssignment: true,
                // No location at all since going online: the toggle itself bumped updatedAt.
                OR: [{ lastLocationAt: { lt: cutoff } }, { lastLocationAt: null, updatedAt: { lt: cutoff } }],
                assignedOrders: { none: { status: { in: DRIVER_VISIBLE_STATUSES } } },
            },
            select: { id: true },
            take: 200,
        });
        for (const driver of quiet) {
            if (await forceDriverOffline(driver.id, "We haven't heard from your phone for a while, so we stopped sending you orders. Open the app and go online when you're ready.")) {
                wentOffline += 1;
            }
        }
    }
    catch (error) {
        console.warn("[driver-assignment-watchdog] Failed to sweep unreachable online drivers", error);
    }
    if (wentOffline > 0) {
        console.log(`[driver-assignment-watchdog] Switched ${wentOffline} unreachable driver(s) offline.`);
    }
    return { wentOffline };
}
/**
 * A driver who can no longer work (suspended by an admin) must not keep orders they haven't
 * collected: their app is locked out, so they can't decline, and an order whose pickup they had
 * already marked "arrived" is exempt from the no-show watchdog — it sat with them forever. Each
 * READY order goes through the normal decline path (OWN_DRIVER → back to the shop, otherwise
 * re-dispatched, trip siblings released with it). Orders already in their hands are left for the
 * shop/admin to resolve in person. Never throws.
 */
async function releaseDriverPrePickupOrders(driverId) {
    let released = 0;
    try {
        await prisma_1.prisma.driver.update({ where: { id: driverId }, data: { isAvailableForAssignment: false } });
        const orders = await prisma_1.prisma.salesOrder.findMany({
            where: { assignedDriverId: driverId, status: client_1.SalesOrderStatus.READY },
            select: { id: true },
            orderBy: { assignedAt: "asc" },
        });
        for (const order of orders) {
            try {
                await declineDriverOrder(driverId, order.id);
                released += 1;
            }
            catch {
                // Already released with a trip sibling, or its state changed meanwhile.
            }
        }
    }
    catch (error) {
        console.warn(`[driver-orders] Failed to release orders of driver ${driverId}`, error);
    }
    return { released };
}
/**
 * Suspension locks the driver's app out, but an order they already collected (OUT_FOR_DELIVERY)
 * can't be released — the goods are physically with them — and it used to sit assigned to a
 * driver who could no longer even mark it delivered, with nobody told. Each such order's shop
 * staff (branch-scoped audience) get a push + in-app alert to reach the customer and then mark the
 * order delivered or cancel it from the order screen (both allowed from OUT_FOR_DELIVERY; marking
 * it delivered also closes the driver's trip). Never throws.
 */
async function notifyStaffOfSuspendedDriverDeliveries(driverId) {
    let notified = 0;
    try {
        const driver = await prisma_1.prisma.driver.findUnique({ where: { id: driverId }, select: { fullName: true, phone: true } });
        const orders = await prisma_1.prisma.salesOrder.findMany({
            where: { assignedDriverId: driverId, status: client_1.SalesOrderStatus.OUT_FOR_DELIVERY },
            select: { id: true, organizationId: true, branchId: true, orderNumber: true },
        });
        for (const order of orders) {
            const title = "Driver suspended mid-delivery";
            const who = driver ? `${driver.fullName}${driver.phone ? ` (${driver.phone})` : ""}` : "The driver";
            const body = `${who} was suspended while carrying order #${order.orderNumber} and can no longer update it. ` +
                "Contact the customer, then mark the order delivered once it's handed over, or cancel it.";
            const data = { salesOrderId: order.id, driverId, reason: "DRIVER_SUSPENDED_MID_DELIVERY" };
            void (0, push_notification_service_1.sendPushToOrgStaff)(order.organizationId, { title, body, data, channelId: "order_alert" }, { branchId: order.branchId }).catch((error) => console.warn(`[driver-orders] Failed to push suspended-driver alert for order ${order.id}`, error));
            // Same "needs a person to act on this order" alert type the auto-assign failure uses — no
            // new enum value (schema change) needed for it to show up in the shop's alert list.
            await (0, notifications_service_1.recordNotificationLog)(prisma_1.prisma, {
                organizationId: order.organizationId,
                type: client_1.NotificationLogType.ORDER_AUTOASSIGN_FAILED,
                title,
                body,
                data,
            }).catch((error) => console.warn(`[driver-orders] Failed to record suspended-driver alert for order ${order.id}`, error));
            notified += 1;
        }
    }
    catch (error) {
        console.warn(`[driver-orders] Failed to alert shops about suspended driver ${driverId}`, error);
    }
    return { notified };
}
async function registerDriverDeviceTokenForDriver(driverId, input) {
    return (0, device_tokens_service_1.upsertDeviceToken)("DRIVER", driverId, input);
}
const DRIVER_HISTORY_PAGE_SIZE = 20;
/**
 * GET /driver/orders/history — finished (delivered or returned) orders assigned to the calling driver, newest first.
 * A separate call from GET /driver/orders (which only ever returns READY/OUT_FOR_DELIVERY, see
 * DRIVER_VISIBLE_STATUSES above) rather than widening that one, since the "active deliveries"
 * list and a "past deliveries" history feed have different UX needs (pagination here, none there).
 */
async function listDriverOrderHistory(driverId, page) {
    const safePage = Math.max(1, page);
    const skip = (safePage - 1) * DRIVER_HISTORY_PAGE_SIZE;
    const [orders, total] = await Promise.all([
        prisma_1.prisma.salesOrder.findMany({
            where: { assignedDriverId: driverId, status: { in: sales_orders_service_1.FINISHED_BY_DRIVER_STATUSES } },
            include: exports.driverOrderInclude,
            orderBy: { deliveredAt: "desc" },
            skip,
            take: DRIVER_HISTORY_PAGE_SIZE,
        }),
        prisma_1.prisma.salesOrder.count({
            where: { assignedDriverId: driverId, status: { in: sales_orders_service_1.FINISHED_BY_DRIVER_STATUSES } },
        }),
    ]);
    return {
        orders: orders.map(serializeFinishedOrder),
        page: safePage,
        pageSize: DRIVER_HISTORY_PAGE_SIZE,
        total,
        hasMore: skip + orders.length < total,
    };
}
/** Midnight in the server's local timezone — good enough for a "today so far" cutoff without
 *  pulling in a timezone library for a single driver-facing dashboard. */
function startOfLocalDay(reference) {
    const start = new Date(reference);
    start.setHours(0, 0, 0, 0);
    return start;
}
// Server-local calendar day (YYYY-MM-DD), the same day boundary startOfLocalDay and the weekday
// counts above use. These keys used to come from toISOString() (a UTC day) while the cursor
// below starts at LOCAL midnight — on any server east of UTC (e.g. IST) local midnight is the
// previous UTC day, so a driver who delivered today saw a current streak of 0, and consecutive
// days never chained into a best streak.
function dayKey(date) {
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${date.getFullYear()}-${month}-${day}`;
}
function rangeStartDate(range, now) {
    const startOfToday = startOfLocalDay(now);
    switch (range) {
        case "today":
            return startOfToday;
        case "week": {
            // ISO-ish "last 7 days including today" rather than calendar-week-so-far — simpler and
            // matches what a driver actually wants to see ("how did the last week go").
            const start = new Date(startOfToday);
            start.setDate(start.getDate() - 6);
            return start;
        }
        case "month": {
            const start = new Date(startOfToday);
            start.setDate(start.getDate() - 29);
            return start;
        }
        case "all":
        default:
            return null;
    }
}
/**
 * Resolves a delivered order's actual driver payout: the real per-order `driverDeliveryFee`
 * persisted at mark-ready time (see computeDriverFare/markSalesOrderReady in
 * sales-orders.service.ts) when present, falling back to the flat `DRIVER_DELIVERY_FEE` env rate
 * for orders that predate that column or whose branch/deliveryAddress coordinates were missing so
 * no distance-based fare could be computed. Preserves historical earnings for those rows instead
 * of silently costing them at 0.
 */
function resolveDeliveryEarning(driverDeliveryFee) {
    return driverDeliveryFee != null ? Number(driverDeliveryFee) : env_1.env.DRIVER_DELIVERY_FEE;
}
/**
 * GET /driver/earnings/summary?range=today|week|month|all — computed entirely from data already
 * on hand (DELIVERED SalesOrder rows assigned to this driver), now using each order's real
 * persisted `driverDeliveryFee` (see resolveDeliveryEarning above) rather than a single flat rate
 * for every delivery. `perDay` is a small array (at most 30 entries for `month`) suitable for a
 * sparkline/bar chart on the driver app's earnings screen.
 */
async function getDriverEarningsSummary(driverId, range) {
    const now = new Date();
    const startDate = rangeStartDate(range, now);
    const deliveredOrders = await prisma_1.prisma.salesOrder.findMany({
        where: {
            assignedDriverId: driverId,
            status: { in: sales_orders_service_1.FINISHED_BY_DRIVER_STATUSES },
            ...(startDate ? { deliveredAt: { gte: startDate } } : {}),
        },
        select: {
            id: true,
            orderNumber: true,
            deliveredAt: true,
            driverDeliveryFee: true,
            branch: { select: shopTitle_1.shopTitleSelect },
        },
        orderBy: { deliveredAt: "desc" },
    });
    const perDayMap = new Map();
    let totalEarnings = 0;
    for (const order of deliveredOrders) {
        if (!order.deliveredAt)
            continue;
        const earning = resolveDeliveryEarning(order.driverDeliveryFee);
        totalEarnings += earning;
        const dateKey = dayKey(order.deliveredAt);
        const existing = perDayMap.get(dateKey) ?? { date: dateKey, deliveries: 0, earnings: 0 };
        existing.deliveries += 1;
        existing.earnings += earning;
        perDayMap.set(dateKey, existing);
    }
    const perDay = Array.from(perDayMap.values()).sort((a, b) => a.date.localeCompare(b.date));
    // Lifetime totals are summed from each order's real fee (same as the range totals above) rather
    // than kept as a lighter `count * flat-rate` query — the entire point of this feature is that
    // earnings reflect real per-order fares, and a lifetime figure that silently reverted to the old
    // flat-rate approximation would be a confusing inconsistency on the same screen as the accurate
    // range totals right above it. A driver's lifetime delivered-order count is small enough (one
    // person's real-world delivery history) that this findMany is not a performance concern; if that
    // ever changes, a raw-SQL `SUM(COALESCE(driverDeliveryFee, :fallback))` aggregate would be the
    // next step rather than reverting to the inaccurate count*constant shortcut.
    const lifetimeOrders = await prisma_1.prisma.salesOrder.findMany({
        where: { assignedDriverId: driverId, status: { in: sales_orders_service_1.FINISHED_BY_DRIVER_STATUSES } },
        select: { driverDeliveryFee: true },
    });
    const lifetimeTotalEarnings = lifetimeOrders.reduce((sum, order) => sum + resolveDeliveryEarning(order.driverDeliveryFee), 0);
    return {
        range,
        averageFeePerDelivery: deliveredOrders.length > 0 ? totalEarnings / deliveredOrders.length : 0,
        totalDeliveries: deliveredOrders.length,
        totalEarnings,
        perDay,
        recentDeliveries: deliveredOrders.slice(0, 10).map((order) => ({
            id: order.id,
            orderNumber: order.orderNumber,
            branchName: (0, shopTitle_1.shopTitle)(order.branch),
            deliveredAt: order.deliveredAt,
            earning: resolveDeliveryEarning(order.driverDeliveryFee),
        })),
        lifetime: {
            totalDeliveries: lifetimeOrders.length,
            totalEarnings: lifetimeTotalEarnings,
        },
    };
}
const WEEKDAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/**
 * GET /driver/performance/summary?range=today|week|month|all — added for the driver app's Round 2
 * "weekly/monthly performance" screen. Deliberately does NOT report a rating: confirmed by reading
 * this file's schema (Driver/SalesOrder) that no rating field exists anywhere yet, so this sticks
 * to metrics derivable from timestamps already on SalesOrder (assignedAt/pickedUpAt/deliveredAt) —
 * average pickup-to-drop-off duration, a weekday breakdown, and a "days with at least one delivery"
 * streak — rather than inventing a fake rating number.
 *
 * `avgDeliveryMinutes`/`fastestDeliveryMinutes` are computed only from orders that have both
 * pickedUpAt and deliveredAt set (true for every order delivered through the normal pickup->deliver
 * flow; excludes any pre-migration or manually-edited row missing one of those). Streaks are
 * intentionally computed over the driver's ENTIRE delivery history, not clipped to `range` — a
 * "your current streak" stat that resets to 0 just because you picked "This week" would be
 * confusing, not useful.
 */
async function getDriverPerformanceSummary(driverId, range) {
    const now = new Date();
    const startDate = rangeStartDate(range, now);
    const [rating, rangeOrders, allDeliveredDates] = await Promise.all([
        (0, driver_ratings_service_1.ownDriverRating)(driverId),
        prisma_1.prisma.salesOrder.findMany({
            where: {
                assignedDriverId: driverId,
                status: client_1.SalesOrderStatus.DELIVERED,
                ...(startDate ? { deliveredAt: { gte: startDate } } : {}),
            },
            select: { pickedUpAt: true, deliveredAt: true },
        }),
        prisma_1.prisma.salesOrder.findMany({
            where: { assignedDriverId: driverId, status: client_1.SalesOrderStatus.DELIVERED, deliveredAt: { not: null } },
            select: { deliveredAt: true },
            orderBy: { deliveredAt: "desc" },
        }),
    ]);
    const durationsMinutes = [];
    const perWeekdayCounts = new Array(7).fill(0);
    for (const order of rangeOrders) {
        if (order.deliveredAt) {
            const weekdayIndex = order.deliveredAt.getDay();
            perWeekdayCounts[weekdayIndex] = (perWeekdayCounts[weekdayIndex] ?? 0) + 1;
        }
        if (order.pickedUpAt && order.deliveredAt) {
            const minutes = (order.deliveredAt.getTime() - order.pickedUpAt.getTime()) / 60_000;
            if (minutes >= 0) {
                durationsMinutes.push(minutes);
            }
        }
    }
    const avgDeliveryMinutes = durationsMinutes.length > 0
        ? Math.round(durationsMinutes.reduce((sum, value) => sum + value, 0) / durationsMinutes.length)
        : null;
    const fastestDeliveryMinutes = durationsMinutes.length > 0 ? Math.round(Math.min(...durationsMinutes)) : null;
    const perWeekday = WEEKDAY_LABELS.map((label, index) => ({
        weekday: index,
        label,
        deliveries: perWeekdayCounts[index] ?? 0,
    }));
    // Distinct local-day keys with >=1 delivery, across all-time history, newest first — used to
    // walk backward day-by-day for both streak stats below.
    const deliveryDayKeys = new Set(allDeliveredDates
        .map((order) => order.deliveredAt)
        .filter((date) => date !== null)
        .map(dayKey));
    const sortedDayKeys = Array.from(deliveryDayKeys).sort((a, b) => b.localeCompare(a));
    let currentStreakDays = 0;
    {
        const cursor = new Date(now);
        cursor.setHours(0, 0, 0, 0);
        // A streak "counts" today even with zero deliveries yet today (a driver checking mid-shift
        // shouldn't see their streak drop to 0 before the day is over) — only walks back from
        // yesterday if today itself has no delivery on file.
        if (!deliveryDayKeys.has(dayKey(cursor))) {
            cursor.setDate(cursor.getDate() - 1);
        }
        while (deliveryDayKeys.has(dayKey(cursor))) {
            currentStreakDays += 1;
            cursor.setDate(cursor.getDate() - 1);
        }
    }
    let bestStreakDays = 0;
    {
        let running = 0;
        let previousKey = null;
        for (let i = sortedDayKeys.length - 1; i >= 0; i -= 1) {
            const key = sortedDayKeys[i];
            if (previousKey === null) {
                running = 1;
            }
            else {
                const previousDate = new Date(`${previousKey}T00:00:00`);
                previousDate.setDate(previousDate.getDate() + 1);
                running = dayKey(previousDate) === key ? running + 1 : 1;
            }
            bestStreakDays = Math.max(bestStreakDays, running);
            previousKey = key;
        }
    }
    return {
        range,
        totalDeliveries: rangeOrders.length,
        avgDeliveryMinutes,
        fastestDeliveryMinutes,
        perWeekday,
        currentStreakDays,
        bestStreakDays,
        rating,
    };
}
/**
 * Periodic watchdog for a non-responsive driver — previously a confirmed, unaddressed gap: once
 * `assignDriverToSalesOrder` sets a READY order's `assignedDriverId`, the ONLY thing that can move
 * it off that driver pre-pickup is the driver's own explicit decline (`declineDriverOrder` above).
 * If a driver never engages at all after being assigned — app killed, push never arrived/was
 * silently swallowed, phone off, no signal — nothing, client or server, ever reassigned the order;
 * it could sit assigned to that one non-responsive driver forever with no fallback.
 *
 * This sweep finds every READY order whose `assignedAt` is older than
 * `env.DRIVER_ASSIGNMENT_STALE_MINUTES` and treats it exactly like a driver-initiated decline:
 * unassigns the stale driver (recording them in `declinedByDriverIds` so they aren't immediately
 * re-matched to the same order they just timed out on), then best-effort tries the same
 * nearest-free-driver re-match `declineDriverOrder` uses. If a replacement is found, the order is
 * reassigned and NearCart is notified of the new driver via `assignDriverToSalesOrder`'s own
 * DRIVER_ASSIGNED webhook (unchanged). If not, the order is left unassigned-but-READY, NearCart is
 * told via a DRIVER_UNASSIGNED event (so a stale driver's name/phone don't linger on the customer's
 * order), and org staff get the same "needs manual attention" alert `markSalesOrderReady`'s
 * auto-assign-failure path and `declineDriverOrder`'s own no-replacement fallback already use
 * (`notifyStaffOfAutoAssignFailure`) — so a stuck order is escalated to a human either way, not
 * left silent.
 *
 * Reuses the existing `ORDER_DRIVER_DECLINE` audit action (with `meta.reason: "WATCHDOG_TIMEOUT"`
 * to distinguish it from a real driver decline) rather than adding a new `AuditAction` enum member
 * — Prisma migrate/db push are known broken against this project's libsql:// connection, and this
 * project's SQLite/Turso schema has no dedicated migration path available for a quick enum add, so
 * reusing the closest existing, semantically-accurate value avoids a schema change entirely for
 * what is functionally the same action (unassign-and-attempt-rematch), just triggered by a timeout
 * instead of an explicit driver tap.
 *
 * Exported as a plain function (mirroring NearCart-Inventory's own order-confirmation-sweep
 * pattern) so it can be invoked directly outside the schedule (manual runs, tests) as well as from
 * the registered cron in jobs/driver-assignment-watchdog.ts.
 */
// Per-tick caps for the two watchdog sweeps below. Both are indexed lookups (SalesOrder
// [status, assignedAt]) so finding the rows stays cheap at any table size, but each row then costs
// a transaction and an outbound push. Unbounded, a backlog — the process was down, a deploy paused
// the cron — would make one tick run for minutes and the next tick start on top of it. The caps
// turn that into steady drainage per two-minute tick, well above any real assignment rate.
const STALE_ASSIGNMENT_SWEEP_BATCH_SIZE = 100;
const NEAR_TIMEOUT_REMINDER_BATCH_SIZE = 200;
async function sweepStaleDriverAssignments() {
    let reassigned = 0;
    let unassigned = 0;
    let failed = 0;
    const staleThreshold = new Date(Date.now() - env_1.env.DRIVER_ASSIGNMENT_STALE_MINUTES * 60_000);
    let staleOrders;
    let acceptedAt = new Map();
    let acceptedTrips = new Set();
    try {
        // A DB error here must never crash the process — this job runs unattended on a schedule,
        // forever (same reasoning as NearCart-Inventory's order-confirmation-sweep).
        staleOrders = await prisma_1.prisma.salesOrder.findMany({
            where: {
                status: client_1.SalesOrderStatus.READY,
                assignedDriverId: { not: null },
                assignedAt: { lt: staleThreshold },
                // A driver who has swiped "arrived at the shop" is demonstrably on the job — typically
                // waiting at the counter while the shop packs. Timing them out here (seen on-device
                // 2026-09-20: the delivery vanished from the driver's screen mid-pickup) punishes the
                // driver for the shop's delay. Only a no-show (never arrived) assignment is stale.
                arrivedForPickupAt: null,
                // Neither is a driver who paid the shop: a no-show does not hand over money.
                goodsPayments: { none: OPEN_GOODS_PAYMENT },
            },
            select: {
                id: true,
                goodsPaymentMode: true,
                organizationId: true,
                branchId: true,
                orderNumber: true,
                assignedDriverId: true,
                assignedAt: true,
                declinedByDriverIds: true,
                externalOrderId: true,
                deliveryTripId: true,
                deliveryDelay: true,
            },
            // Longest-stale first: those are the customers who have been waiting on a no-show driver
            // the longest, so they are the ones to rematch first if a backlog ever forms.
            orderBy: { assignedAt: "asc" },
            take: STALE_ASSIGNMENT_SWEEP_BATCH_SIZE,
        });
        acceptedAt = await findAcceptedAssignments(staleOrders);
        acceptedTrips = await findAcceptedTripIds(staleOrders);
    }
    catch (error) {
        console.warn("[driver-assignment-watchdog] Failed to query stale assignments — skipping this tick", error);
        return { reassigned: 0, unassigned: 0, failed: 0 };
    }
    for (const order of staleOrders) {
        const staleDriverId = order.assignedDriverId;
        if (!staleDriverId) {
            // Can't happen given the WHERE clause above — defensive only.
            continue;
        }
        // Accepted ("on my way"): the driver is riding to the shop — allow for that ride. An order the
        // dispatcher added to a trip the driver already accepted ("Order added to your trip") counts
        // as accepted too: timing it out would give up the whole accepted trip with it.
        const acceptedCutoff = Date.now() - env_1.env.DRIVER_ACCEPTED_STALE_MINUTES * 60_000;
        const isAccepted = acceptedAt.has(order.id) || (order.deliveryTripId != null && acceptedTrips.has(order.deliveryTripId));
        if (isAccepted && order.assignedAt && order.assignedAt.getTime() >= acceptedCutoff) {
            continue;
        }
        // Said "running late" and that time isn't over.
        if (((0, roadReports_1.parseDelay)(order.deliveryDelay)?.until.getTime() ?? 0) > Date.now())
            continue;
        try {
            // Delivery batching: on a multi-stop trip the driver may be at (or past) another stop while
            // this one waits its turn — that driver is working, not a no-show. Only a trip nothing has
            // happened on yet can time out.
            if (await hasTripActivity(order.deliveryTripId))
                continue;
            const outcome = await releaseUnansweredAssignment(order, staleDriverId, "WATCHDOG_TIMEOUT");
            if (outcome === "reassigned")
                reassigned += 1;
            else if (outcome === "unassigned")
                unassigned += 1;
        }
        catch (error) {
            failed += 1;
            console.warn(`[driver-assignment-watchdog] Failed to process stale assignment for order ${order.orderNumber}`, error);
        }
    }
    if (reassigned || unassigned || failed) {
        console.log(`[driver-assignment-watchdog] reassigned: ${reassigned}, unassigned (no replacement): ${unassigned}, failed: ${failed}.`);
    }
    return { reassigned, unassigned, failed };
}
/** True when something has already happened on this trip (an arrival, a payment, a pickup, a delivery). */
async function hasTripActivity(tripId) {
    if (!tripId)
        return false;
    const count = await prisma_1.prisma.salesOrder.count({
        where: {
            deliveryTripId: tripId,
            OR: [
                { arrivedForPickupAt: { not: null } },
                { status: { in: [client_1.SalesOrderStatus.OUT_FOR_DELIVERY, ...sales_orders_service_1.FINISHED_BY_DRIVER_STATUSES] } },
                { goodsPayments: { some: OPEN_GOODS_PAYMENT } },
            ],
        },
    });
    return count > 0;
}
/**
 * Trips (of the given orders) on which the assigned driver has accepted at least one order still
 * waiting for pickup. The no-show watchdog gives an order added to such a trip the longer time too,
 * and it may be paid along with the rest at the shop. (An unanswered one normally goes earlier, see
 * expireUnacceptedOffers; this is for apps that never answer.)
 */
async function findAcceptedTripIds(orders) {
    const tripIds = [...new Set(orders.map((order) => order.deliveryTripId).filter((id) => id != null))];
    if (tripIds.length === 0)
        return new Set();
    const siblings = await prisma_1.prisma.salesOrder.findMany({
        where: { deliveryTripId: { in: tripIds }, status: client_1.SalesOrderStatus.READY, assignedDriverId: { not: null } },
        select: { id: true, assignedDriverId: true, assignedAt: true, deliveryTripId: true },
    });
    const accepted = await findAcceptedAssignments(siblings);
    return new Set(siblings
        .filter((sibling) => accepted.has(sibling.id) && sibling.deliveryTripId)
        .map((sibling) => sibling.deliveryTripId));
}
/**
 * Orders the driver keeps when they give this one up. An order added to a trip they already took is
 * a question of its own: if they say no to it, or don't answer, everything they accepted (or already
 * started on) stays with them. Empty when the order is one they had accepted, or part of a trip
 * nobody has answered yet: then the whole trip is given up. Call it before the order is unassigned.
 */
async function keptOnTrip(order, driverId) {
    if (!order.deliveryTripId)
        return new Set();
    const onTrip = await prisma_1.prisma.salesOrder.findMany({
        where: { deliveryTripId: order.deliveryTripId, assignedDriverId: driverId, status: { in: [client_1.SalesOrderStatus.READY, client_1.SalesOrderStatus.OUT_FOR_DELIVERY] } },
        select: {
            id: true, status: true, assignedDriverId: true, assignedAt: true, arrivedForPickupAt: true,
            goodsPayments: { where: { driverId, refundStatus: null }, select: { id: true } },
        },
    });
    const accepted = await findAcceptedAssignments(onTrip);
    if (accepted.size === 0)
        return new Set();
    const taken = new Set(onTrip
        .filter((item) => accepted.has(item.id) || item.status !== client_1.SalesOrderStatus.READY || item.arrivedForPickupAt || item.goodsPayments.length > 0)
        .map((item) => item.id));
    return taken.has(order.id) ? new Set() : taken;
}
/**
 * Takes an assignment the driver never answered away from them and hands it on — shared by the
 * no-show watchdog (WATCHDOG_TIMEOUT, after DRIVER_ASSIGNMENT_STALE_MINUTES) and the offer expiry
 * (OFFER_EXPIRED, after DRIVER_OFFER_TIMEOUT_SECONDS, see expireUnacceptedOffers). The driver is
 * added to the order's decline history so the order isn't offered straight back to them.
 * OWN_DRIVER orders go back to the shop to pick again, never to the pool; everything else is
 * re-dispatched (trip siblings with it), and staff are alerted when no replacement is found.
 * Returns null when the order changed meanwhile (picked up, declined, cancelled — they win).
 */
async function releaseUnansweredAssignment(order, staleDriverId, reason) {
    const declinedByDriverIds = Array.from(new Set([...(0, sales_orders_service_1.parseDeclinedDriverIds)(order.declinedByDriverIds), staleDriverId]));
    // A driver who never came loses the whole trip; an unanswered offer costs only what was offered.
    const kept = reason === "OFFER_EXPIRED" ? await keptOnTrip(order, staleDriverId) : new Set();
    let refunds = [];
    const updated = await prisma_1.prisma.$transaction(async (tx) => {
        // Same atomic guard shape as declineDriverOrder above: only unassign if this exact
        // driver is still the one assigned and the order is still READY — a genuine pickup or a
        // real decline racing this same tick must win over the watchdog, not get clobbered by it.
        const { count } = await tx.salesOrder.updateMany({
            where: { id: order.id, assignedDriverId: staleDriverId, status: client_1.SalesOrderStatus.READY },
            data: {
                assignedDriverId: null,
                assignedById: null,
                assignedAt: null,
                // See declineDriverOrder — a timed-out driver's arrival must not outlive them.
                arrivedForPickupAt: null,
                pickupProblem: client_1.Prisma.DbNull,
                deliveryDelay: client_1.Prisma.DbNull,
                deliveryTripId: null,
                declinedByDriverIds,
            },
        });
        if (count === 0) {
            return null;
        }
        // Paid orders are left alone by both sweeps; this is for a payment made at this very moment.
        refunds = await (0, goods_payments_ledger_1.openGoodsRefunds)(tx, staleDriverId, [order], client_1.GoodsRefundReason.DRIVER_CHANGED);
        const result = await tx.salesOrder.findUniqueOrThrow({
            where: { id: order.id },
            include: exports.driverOrderInclude,
        });
        await (0, audit_service_1.createAuditLog)(tx, {
            organizationId: order.organizationId,
            action: client_1.AuditAction.ORDER_DRIVER_DECLINE,
            entityType: "SalesOrder",
            entityId: order.id,
            before: { status: client_1.SalesOrderStatus.READY, assignedDriverId: staleDriverId },
            after: { status: result.status, assignedDriverId: null },
            meta: { driverId: staleDriverId, declinedByDriverIds, reason, ...(kept.size > 0 ? { addedToTrip: order.deliveryTripId } : {}) },
        });
        return result;
    });
    if (!updated) {
        // Raced with a genuine pickup/decline/cancel between the caller's query and this transaction
        // — nothing to do, the order is no longer in the state the caller detected.
        return null;
    }
    void (0, goods_payments_ledger_1.tellAboutRefunds)(refunds);
    if (reason === "WATCHDOG_TIMEOUT") {
        // A no-show driver left online is simply the first pick for the next order too, which then
        // waits out another full timeout. Take them offline before re-dispatching.
        const tookOffline = await forceDriverOffline(staleDriverId, `Order #${updated.orderNumber} went to another driver because it wasn't picked up in time. Go online again when you're ready.`);
        if (!tookOffline) {
            // Already offline (they switched off after accepting, e.g. "no new orders, I'll finish
            // this one"): the order still vanished from their app, so say why instead of silently.
            // No `salesOrderId` in data on purpose — the apps treat that key as "new assignment".
            void (0, push_notification_service_1.sendPushToDriver)(staleDriverId, {
                title: "Order given to another driver",
                body: `Order #${updated.orderNumber} went to another driver because it wasn't picked up in time.`,
                data: { type: "ORDER_UNASSIGNED", orderId: updated.id },
                channelId: "order_alert",
            }).catch(() => undefined);
        }
    }
    else {
        // A missed offer alone doesn't take the driver offline — repeated misses do (see
        // enforceMissedOfferLimit). Either way their offer card must go away with an explanation.
        const wentOffline = await enforceMissedOfferLimit(staleDriverId);
        if (!wentOffline) {
            void (0, push_notification_service_1.sendPushToDriver)(staleDriverId, {
                title: "Offer expired",
                body: `Order #${updated.orderNumber} went to another driver because it wasn't accepted in time.`,
                data: { type: "ORDER_UNASSIGNED", orderId: updated.id },
                channelId: "order_alert",
            }).catch(() => undefined);
        }
    }
    // Own-driver orders go back to the shop to pick again, never to the pool.
    if (updated.driverDispatchMode === client_1.DriverDispatchMode.OWN_DRIVER) {
        if (updated.externalOrderId) {
            void (0, order_event_webhook_service_1.notifyOrderEvent)({
                externalOrderId: updated.externalOrderId,
                status: updated.status,
                eventType: "DRIVER_UNASSIGNED",
            });
        }
        const staleDriver = await prisma_1.prisma.driver.findUnique({ where: { id: staleDriverId }, select: { fullName: true } });
        void (0, sales_orders_service_1.notifyStaffOwnDriverNeeded)(updated.organizationId, updated, "TIMED_OUT", staleDriver?.fullName);
        return "unassigned";
    }
    try {
        // The driver's other stops on the same trip go back to the pool with this one.
        await (0, dispatch_service_1.releaseTripSiblings)(order.deliveryTripId, staleDriverId, reason, kept);
        await (0, dispatch_service_1.runDispatch)(reason === "WATCHDOG_TIMEOUT" ? "watchdog-timeout" : "offer-expired");
        const current = await prisma_1.prisma.salesOrder.findUnique({
            where: { id: updated.id },
            select: { assignedDriverId: true },
        });
        if (current?.assignedDriverId) {
            return "reassigned";
        }
    }
    catch (error) {
        console.warn(`[driver-assignment-watchdog] Re-assignment after ${reason} failed for order ${updated.id}`, error);
    }
    // Without this, NearCart never learns the assignment was reversed and keeps showing the
    // timed-out driver's stale name/phone on the order — same reasoning as the matching branch
    // in declineDriverOrder above.
    if (updated.externalOrderId) {
        void (0, order_event_webhook_service_1.notifyOrderEvent)({
            externalOrderId: updated.externalOrderId,
            status: updated.status,
            eventType: "DRIVER_UNASSIGNED",
        });
    }
    // No replacement driver found — escalate to org staff, same as markSalesOrderReady's
    // auto-assign-failure path and declineDriverOrder's own no-replacement fallback, so a stuck
    // order is never silent.
    void (0, sales_orders_service_1.notifyStaffOfAutoAssignFailure)(updated.organizationId, updated);
    return "unassigned";
}
// ───────────────────────────── offer expiry & missed offers ─────────────────────────────
/** Audit `meta.reason` values that count as a missed offer (see enforceMissedOfferLimit). */
const MISSED_OFFER_REASON_SERVER = "OFFER_EXPIRED";
const MISSED_OFFER_REASON_CLIENT = "CLIENT_TIMEOUT";
const MISSED_OFFER_REASONS = new Set([MISSED_OFFER_REASON_SERVER, MISSED_OFFER_REASON_CLIENT]);
/**
 * Offers this driver let lapse within DRIVER_MISSED_OFFER_WINDOW_MINUTES: expired server-side
 * (OFFER_EXPIRED) or auto-declined by the app's countdown (CLIENT_TIMEOUT). Counted from the
 * ORDER_DRIVER_DECLINE audit rows those write — no schema change. Rows written for trip siblings
 * released along with the missed order (`releasedWithTrip`) don't count: one offer, one miss. Nor do
 * orders added to a trip (`addedToTrip`): someone riding can't be expected to answer the phone.
 * Misses before the driver was last switched offline for this don't count again.
 */
async function countMissedOffers(driverId) {
    const windowStart = Date.now() - env_1.env.DRIVER_MISSED_OFFER_WINDOW_MINUTES * 60_000;
    const resetAt = await (0, driver_client_caps_1.getMissedOffersResetAt)(driverId);
    const since = new Date(Math.max(windowStart, resetAt ? resetAt.getTime() + 1 : 0));
    const rows = await prisma_1.prisma.auditLog.findMany({
        where: { action: client_1.AuditAction.ORDER_DRIVER_DECLINE, entityType: "SalesOrder", createdAt: { gte: since } },
        select: { meta: true },
        orderBy: { createdAt: "desc" },
        take: 5_000,
    });
    let missed = 0;
    for (const row of rows) {
        let meta = row.meta;
        if (typeof meta === "string") {
            try {
                meta = JSON.parse(meta);
            }
            catch {
                continue;
            }
        }
        if (!meta || typeof meta !== "object")
            continue;
        const record = meta;
        if (record.driverId !== driverId || record.releasedWithTrip || record.addedToTrip)
            continue;
        if (typeof record.reason === "string" && MISSED_OFFER_REASONS.has(record.reason))
            missed += 1;
    }
    return missed;
}
/**
 * Switches a driver offline once they've missed DRIVER_MISSED_OFFER_LIMIT offers within the
 * window — they're evidently not watching the phone, and every missed offer costs a customer
 * DRIVER_OFFER_TIMEOUT_SECONDS. Returns true when it took them offline. Never throws.
 */
async function enforceMissedOfferLimit(driverId) {
    try {
        const missed = await countMissedOffers(driverId);
        if (missed < env_1.env.DRIVER_MISSED_OFFER_LIMIT)
            return false;
        const tookOffline = await forceDriverOffline(driverId, `You missed ${missed} delivery requests in a row, so we stopped sending you orders. Go online again when you're ready to accept.`);
        if (tookOffline) {
            // Start counting afresh once they come back online.
            await (0, driver_client_caps_1.markMissedOffersReset)(driverId, new Date(), env_1.env.DRIVER_MISSED_OFFER_WINDOW_MINUTES * 60);
        }
        return tookOffline;
    }
    catch (error) {
        console.warn(`[driver-orders] Failed to check missed offers for driver ${driverId}`, error);
        return false;
    }
}
const OFFER_EXPIRY_BATCH_SIZE = 100;
/**
 * Releases offers nobody accepted within DRIVER_OFFER_TIMEOUT_SECONDS and re-dispatches them, so a
 * customer doesn't wait the full no-show window (DRIVER_ASSIGNMENT_STALE_MINUTES) on a driver who
 * never looked at the phone. Runs on the dispatch tick (jobs/dispatch-tick.ts, every
 * DISPATCH_TICK_SECONDS) — the 2-minute watchdog cron is too coarse for a 90 s limit.
 *
 * HARD CONSTRAINT: only drivers whose app has declared it sends accepts (X-Driver-Client-Caps:
 * accept, remembered per driver — see driver-client-caps.ts). Older app builds never call
 * POST /driver/orders/:id/accept; applying this to them would take every order off them after
 * 90 s. Their assignments keep today's watchdog behaviour. Also skipped: orders the driver
 * accepted and a driver who has reached the shop. An order added to a trip they had taken goes
 * alone, the rest of the trip stays theirs (see keptOnTrip). OWN_DRIVER orders go back to the shop (never auto-reassigned). Never throws.
 */
async function expireUnacceptedOffers() {
    let expired = 0;
    let reassigned = 0;
    try {
        const cutoff = new Date(Date.now() - env_1.env.DRIVER_OFFER_TIMEOUT_SECONDS * 1000);
        const candidates = await prisma_1.prisma.salesOrder.findMany({
            where: {
                status: client_1.SalesOrderStatus.READY,
                assignedDriverId: { not: null },
                assignedAt: { lt: cutoff },
                arrivedForPickupAt: null,
                goodsPayments: { none: OPEN_GOODS_PAYMENT },
            },
            select: {
                id: true,
                goodsPaymentMode: true,
                organizationId: true,
                orderNumber: true,
                assignedDriverId: true,
                assignedAt: true,
                declinedByDriverIds: true,
                deliveryTripId: true,
            },
            orderBy: { assignedAt: "asc" },
            take: OFFER_EXPIRY_BATCH_SIZE,
        });
        if (candidates.length === 0)
            return { expired, reassigned };
        const capable = new Set();
        for (const driverId of new Set(candidates.map((order) => order.assignedDriverId))) {
            if (await (0, driver_client_caps_1.driverSupportsAccept)(driverId))
                capable.add(driverId);
        }
        const offers = candidates.filter((order) => capable.has(order.assignedDriverId));
        if (offers.length === 0)
            return { expired, reassigned };
        const accepted = await findAcceptedAssignments(offers);
        const handledTrips = new Set();
        for (const order of offers) {
            if (accepted.has(order.id))
                continue;
            if (order.deliveryTripId) {
                // One offer per trip: releasing one order releases everything offered with it.
                if (handledTrips.has(order.deliveryTripId))
                    continue;
                handledTrips.add(order.deliveryTripId);
            }
            try {
                // Working on a trip they never formally accepted (hasTripActivity): that is an answer too.
                if ((await keptOnTrip(order, order.assignedDriverId)).size === 0 && (await hasTripActivity(order.deliveryTripId)))
                    continue;
                const outcome = await releaseUnansweredAssignment(order, order.assignedDriverId, "OFFER_EXPIRED");
                if (outcome)
                    expired += 1;
                if (outcome === "reassigned")
                    reassigned += 1;
            }
            catch (error) {
                console.warn(`[offer-expiry] Failed to expire the offer of order ${order.orderNumber}`, error);
            }
        }
    }
    catch (error) {
        console.warn("[offer-expiry] Failed to sweep unaccepted offers", error);
    }
    if (expired > 0) {
        console.log(`[offer-expiry] Expired ${expired} unaccepted offer(s), ${reassigned} re-assigned.`);
    }
    return { expired, reassigned };
}
/**
 * NEW FEATURE: best-effort reminder push for a driver whose assignment is approaching — but
 * hasn't yet hit — the watchdog's staleness threshold above. A driver who genuinely just forgot
 * about a pickup benefits from a nudge before losing the order to reassignment, rather than only
 * finding out after the fact. Fires once per order, at roughly the halfway point of
 * `DRIVER_ASSIGNMENT_STALE_MINUTES`, using a time-window check (`assignedAt` falling inside a
 * slice sized to this job's own tick interval) instead of a persisted "already reminded" flag —
 * deliberately avoiding a schema change for a nice-to-have notification. A missed tick just means
 * a driver doesn't get a reminder for that one order (silent degradation, not a resend/spam
 * risk); the window is sized a little wider than the tick interval so an occasional delayed tick
 * doesn't cause a false negative, at the cost of a rare, harmless double-send.
 *
 * Registered on the same schedule as `sweepStaleDriverAssignments` (see
 * jobs/driver-assignment-watchdog.ts) — the coupling between `windowMinutes` below and that job's
 * actual tick interval is real and intentional; if that schedule ever changes, this window should
 * move with it.
 */
async function sendNearTimeoutReminders() {
    const halfwayMinutes = env_1.env.DRIVER_ASSIGNMENT_STALE_MINUTES / 2;
    const windowMinutes = 3; // comfortably straddles the every-2-minutes tick interval
    const windowStart = new Date(Date.now() - (halfwayMinutes + windowMinutes) * 60_000);
    const windowEnd = new Date(Date.now() - halfwayMinutes * 60_000);
    let candidates;
    try {
        candidates = await prisma_1.prisma.salesOrder.findMany({
            where: {
                status: client_1.SalesOrderStatus.READY,
                assignedDriverId: { not: null },
                assignedAt: { gte: windowStart, lt: windowEnd },
                // Same exemption as the unassign sweep above: no "you're about to lose this order" nag
                // for a driver already standing at the shop.
                arrivedForPickupAt: null,
            },
            select: { id: true, orderNumber: true, assignedDriverId: true, assignedAt: true },
            orderBy: { assignedAt: "asc" },
            take: NEAR_TIMEOUT_REMINDER_BATCH_SIZE,
        });
        // A driver who already accepted is on the way; "confirm you're on your way" would be noise.
        const accepted = await findAcceptedAssignments(candidates);
        candidates = candidates.filter((order) => !accepted.has(order.id));
    }
    catch (error) {
        console.warn("[driver-assignment-watchdog] Failed to query near-timeout reminders — skipping this tick", error);
        return { reminded: 0 };
    }
    let reminded = 0;
    for (const order of candidates) {
        if (!order.assignedDriverId) {
            continue;
        }
        try {
            await (0, push_notification_service_1.sendPushToDriver)(order.assignedDriverId, {
                title: "Don't forget this pickup",
                body: `Order #${order.orderNumber} is still waiting for pickup — open it and accept if you're on your way, or decline so someone else can take it.`,
                data: { salesOrderId: order.id },
                channelId: "order_alert",
            });
            reminded += 1;
        }
        catch (error) {
            console.warn(`[driver-assignment-watchdog] Failed to send near-timeout reminder for order ${order.orderNumber}`, error);
        }
    }
    if (reminded > 0) {
        console.log(`[driver-assignment-watchdog] Sent ${reminded} near-timeout reminder(s).`);
    }
    return { reminded };
}
