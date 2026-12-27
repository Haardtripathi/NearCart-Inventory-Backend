"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.reportOrderChatMessage = reportOrderChatMessage;
exports.listOrderChatReports = listOrderChatReports;
exports.reviewOrderChatReport = reviewOrderChatReport;
exports.listOrderChats = listOrderChats;
exports.readOrderChat = readOrderChat;
exports.markOrderChatRead = markOrderChatRead;
exports.sendOrderChatMessage = sendOrderChatMessage;
exports.sendOrderChatPhoto = sendOrderChatPhoto;
exports.countUnreadChats = countUnreadChats;
/**
 * Chat about an order: customer–shop, customer–driver and shop–driver (owner's decisions
 * 2026-12-19). Everything lives here because shop and driver do; the customer comes in through
 * NearCart over the marketplace bridge.
 *
 * - A driver has a chat only after accepting. Another driver on the order gets a fresh one; the
 *   driver before loses access, customer and shop keep the old one to read.
 * - Writing ends 1 h (driver) or 48 h (shop) after the order is finished, at once when it is
 *   cancelled. Reading stays.
 */
const client_1 = require("@prisma/client");
const prisma_1 = require("../../config/prisma");
const order_event_webhook_service_1 = require("../../services/order-event-webhook.service");
const push_notification_service_1 = require("../../services/push-notification.service");
const driverAssignment_1 = require("../../utils/driverAssignment");
const ApiError_1 = require("../../utils/ApiError");
const branchAccess_1 = require("../../utils/branchAccess");
const driver_orders_service_1 = require("../driver-orders/driver-orders.service");
const evidenceImage_1 = require("../../utils/evidenceImage");
const shopTitle_1 = require("../../utils/shopTitle");
const uploads_service_1 = require("../uploads/uploads.service");
const HOUR = 60 * 60_000;
const DRIVER_CHAT_OPEN_AFTER_MS = 1 * HOUR;
const SHOP_CHAT_OPEN_AFTER_MS = 48 * HOUR;
const PAGE_SIZE = 50;
const MAX_MESSAGES_PER_MINUTE = 20;
/** No second alert for someone who still hasn't read the one from a moment ago. */
const QUIET_AFTER_PUSH_MS = 60_000;
/** What apps from before photos show for one. */
const PHOTO_TEXT = "Photo";
const KINDS = {
    CUSTOMER: [client_1.OrderChatKind.CUSTOMER_SHOP, client_1.OrderChatKind.CUSTOMER_DRIVER],
    SHOP: [client_1.OrderChatKind.CUSTOMER_SHOP, client_1.OrderChatKind.SHOP_DRIVER],
    DRIVER: [client_1.OrderChatKind.CUSTOMER_DRIVER, client_1.OrderChatKind.SHOP_DRIVER],
};
const READ_FIELD = { CUSTOMER: "customerReadSeq", SHOP: "shopReadSeq", DRIVER: "driverReadSeq" };
const SIDES = {
    CUSTOMER_SHOP: ["CUSTOMER", "SHOP"],
    CUSTOMER_DRIVER: ["CUSTOMER", "DRIVER"],
    SHOP_DRIVER: ["SHOP", "DRIVER"],
};
/** Kept here so the five apps offer the same ones. Key: who writes, then to whom. */
const QUICK_REPLIES = {
    "CUSTOMER>SHOP": ["Is my order ready?", "Please pack it carefully", "Please call me"],
    "CUSTOMER>DRIVER": ["Where are you?", "I'm coming down", "Please leave it at the door", "Please call me"],
    "SHOP>CUSTOMER": ["Your order will be ready soon", "One item is not available, please call us", "Thank you!"],
    "SHOP>DRIVER": ["The order is ready, please come", "Please come to the counter", "5 more minutes, please wait"],
    "DRIVER>CUSTOMER": ["I'm on my way", "I've reached, please come out", "Which floor or flat?", "I'm 5 minutes late, sorry"],
    "DRIVER>SHOP": ["I've reached the shop", "Is the order ready?", "I'll be there in 5 minutes"],
};
const orderSelect = {
    id: true,
    organizationId: true,
    branchId: true,
    orderNumber: true,
    externalOrderId: true,
    externalOrderNumber: true,
    status: true,
    deliveredAt: true,
    assignedDriverId: true,
    assignedAt: true,
    arrivedForPickupAt: true,
    pickedUpAt: true,
    branch: { select: shopTitle_1.shopTitleSelect },
    customer: { select: { name: true } },
    assignedDriver: { select: { fullName: true } },
};
// Old links still open the archived conversation for the customer or shop.
const roomName = (kind, driverId, assignmentKey) => [kind, driverId, assignmentKey].filter(Boolean).join("-");
const otherSide = (kind, side) => SIDES[kind].find((other) => other !== side);
async function loadOrder(viewer) {
    const order = await prisma_1.prisma.salesOrder.findFirst({
        where: viewer.side === "CUSTOMER"
            ? { organizationId: viewer.organizationId, externalOrderId: viewer.externalOrderId }
            : viewer.side === "SHOP"
                ? { id: viewer.orderId, organizationId: viewer.organizationId }
                : { id: viewer.orderId, assignedDriverId: viewer.driverId },
        select: orderSelect,
    });
    if (!order) {
        throw ApiError_1.ApiError.notFound(viewer.side === "DRIVER" ? "This order is no longer assigned to you" : "Sales order not found");
    }
    if (viewer.side === "SHOP")
        (0, branchAccess_1.assertBranchAccessOrThrow)(viewer.branchAccess, order.branchId);
    return order;
}
/** Until when this chat can be written in: null = no end yet, a past date = closed. */
function closesAt(kind, order) {
    switch (order.status) {
        case client_1.SalesOrderStatus.PENDING:
        case client_1.SalesOrderStatus.CONFIRMED:
        case client_1.SalesOrderStatus.READY:
        case client_1.SalesOrderStatus.OUT_FOR_DELIVERY:
            return null;
        case client_1.SalesOrderStatus.DELIVERED:
        case client_1.SalesOrderStatus.RETURNED:
            return new Date((order.deliveredAt?.getTime() ?? 0) +
                (kind === client_1.OrderChatKind.CUSTOMER_SHOP ? SHOP_CHAT_OPEN_AFTER_MS : DRIVER_CHAT_OPEN_AFTER_MS));
        default:
            return new Date(0);
    }
}
async function listRooms(viewer, order) {
    const rows = await prisma_1.prisma.orderChat.findMany({
        where: { salesOrderId: order.id, kind: { in: KINDS[viewer.side] } },
        orderBy: { createdAt: "asc" },
    });
    const accepted = Boolean((await (0, driver_orders_service_1.resolveDriverAcceptance)([order])).get(order.id));
    const currentDriverId = accepted ? order.assignedDriverId : null;
    return KINDS[viewer.side].flatMap((kind) => {
        const withCustomer = kind !== client_1.OrderChatKind.SHOP_DRIVER;
        // Walk-in and phone orders have no customer app on the other end.
        if (withCustomer && !order.externalOrderId)
            return [];
        const driverId = kind === client_1.OrderChatKind.CUSTOMER_SHOP ? "" : currentDriverId;
        const assignmentKey = driverId ? (0, driverAssignment_1.driverAssignmentKey)(order.assignedAt) : "";
        const rooms = [];
        const currentRow = rows.find((item) => item.kind === kind && item.driverId === driverId && item.assignmentKey === assignmentKey);
        if (driverId !== null) {
            rooms.push({ room: roomName(kind, driverId, assignmentKey), kind, driverId, assignmentKey, current: true, row: currentRow ?? null });
        }
        if (viewer.side !== "DRIVER") {
            for (const row of rows) {
                if (row.kind === kind && row !== currentRow && row.lastSeq > 0) {
                    rooms.push({
                        room: roomName(kind, row.driverId, row.assignmentKey),
                        kind, driverId: row.driverId, assignmentKey: row.assignmentKey, current: false, row,
                    });
                }
            }
        }
        return rooms;
    });
}
async function findRoom(viewer, order, name) {
    // The bare kind means the chat in use right now.
    const room = (await listRooms(viewer, order)).find((item) => item.room === name || (item.current && item.kind === name));
    if (!room)
        throw ApiError_1.ApiError.notFound("This chat is not available");
    return room;
}
async function buildViews(viewer, order, rooms) {
    const earlier = rooms.filter((room) => !room.current).map((room) => room.driverId);
    const [drivers, newest] = await Promise.all([
        earlier.length
            ? prisma_1.prisma.driver.findMany({ where: { id: { in: earlier } }, select: { id: true, fullName: true } })
            : [],
        prisma_1.prisma.orderChatMessage.findMany({
            where: { OR: rooms.flatMap((room) => (room.row?.lastSeq ? [{ chatId: room.row.id, seq: room.row.lastSeq }] : [])) },
        }),
    ]);
    return rooms.map(({ room, kind, driverId, current, row }) => {
        const other = otherSide(kind, viewer.side);
        const end = closesAt(kind, order);
        const canWrite = current && (!end || end.getTime() > Date.now());
        const last = row ? newest.find((message) => message.chatId === row.id) : undefined;
        const names = {
            CUSTOMER: order.customer?.name ?? "Customer",
            SHOP: (0, shopTitle_1.shopTitle)(order.branch),
            DRIVER: (current ? order.assignedDriver?.fullName : drivers.find((driver) => driver.id === driverId)?.fullName) ?? "Driver",
        };
        return {
            room,
            kind,
            with: other,
            name: names[other],
            orderNumber: order.externalOrderNumber ?? order.orderNumber,
            /** false: a chat with a driver who is no longer on this order. */
            current,
            canWrite,
            closesAt: canWrite && end ? end.toISOString() : null,
            unread: row ? Math.max(0, row.lastSeq - row[READ_FIELD[viewer.side]]) : 0,
            lastSeq: row?.lastSeq ?? 0,
            seenSeq: row?.[READ_FIELD[other]] ?? 0,
            lastMessage: last ? { body: last.body, mine: last.side === viewer.side, createdAt: last.createdAt.toISOString() } : null,
            quickReplies: canWrite ? (QUICK_REPLIES[`${viewer.side}>${other}`] ?? []) : [],
        };
    });
}
function messageView(message, viewer) {
    return {
        id: message.id,
        seq: message.seq,
        mine: message.side === viewer.side,
        // Only colleagues see which of them wrote.
        authorName: viewer.side === "SHOP" && message.side === "SHOP" ? message.authorName : null,
        body: message.body,
        photoUrl: message.photoUrl ? (0, uploads_service_1.chatPhotoViewUrl)(message.photoUrl) : null,
        clientMessageId: message.side === viewer.side ? message.clientMessageId : null,
        createdAt: message.createdAt.toISOString(),
    };
}
async function reportOrderChatMessage(viewer, name, messageId, reason) {
    const order = await loadOrder(viewer);
    const room = await findRoom(viewer, order, name);
    if (!room.row || room.room !== name)
        throw ApiError_1.ApiError.notFound("Message not found");
    const chatId = room.row.id;
    const reporterKey = viewer.side === "SHOP" ? `SHOP:${viewer.userId}` : viewer.side === "DRIVER" ? `DRIVER:${viewer.driverId}` : "CUSTOMER";
    const { report, isNew } = await prisma_1.prisma.$transaction(async (tx) => {
        await tx.orderChat.update({ where: { id: chatId }, data: { lastSeq: { increment: 0 } } });
        if (viewer.side === "DRIVER") {
            const current = await tx.salesOrder.findUniqueOrThrow({ where: { id: order.id }, select: orderSelect });
            if (current.assignedDriverId !== viewer.driverId || (0, driverAssignment_1.driverAssignmentKey)(current.assignedAt) !== room.assignmentKey) {
                throw ApiError_1.ApiError.notFound("Message not found");
            }
        }
        const message = await tx.orderChatMessage.findFirst({
            where: { id: messageId, chatId, side: { not: viewer.side } },
            select: { id: true },
        });
        if (!message)
            throw ApiError_1.ApiError.notFound("Message not found");
        const isNew = (await tx.orderChatReport.count({ where: { messageId, reporterKey } })) === 0;
        const report = await tx.orderChatReport.upsert({
            where: { messageId_reporterKey: { messageId, reporterKey } },
            create: { messageId, reporterKey, side: viewer.side, reason },
            update: {},
            select: { id: true },
        });
        return { report, isNew };
    });
    if (isNew) {
        void (0, push_notification_service_1.sendPushToAdmins)({
            title: `A chat message was reported, order #${order.orderNumber}`,
            body: reason,
            data: { type: "CHAT_REPORT", reportId: report.id },
        }).catch((error) => console.warn(`[order-chat] Could not tell the admins about report ${report.id}`, error));
    }
    return report;
}
async function listOrderChatReports() {
    const items = await prisma_1.prisma.orderChatReport.findMany({
        where: { reviewedAt: null },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: 100,
        select: {
            id: true, side: true, reason: true, createdAt: true,
            message: { select: {
                    id: true, body: true, photoUrl: true, side: true, createdAt: true,
                    chat: { select: { kind: true, salesOrderId: true, salesOrder: { select: { orderNumber: true } } } },
                } },
        },
    });
    return {
        items: items.map((item) => ({
            ...item,
            message: { ...item.message, photoUrl: item.message.photoUrl ? (0, uploads_service_1.chatPhotoViewUrl)(item.message.photoUrl) : null },
        })),
    };
}
async function reviewOrderChatReport(id, userId) {
    await prisma_1.prisma.orderChatReport.updateMany({ where: { id, reviewedAt: null }, data: { reviewedAt: new Date(), reviewedBy: userId } });
    const report = await prisma_1.prisma.orderChatReport.findUnique({ where: { id }, select: { id: true, reviewedAt: true } });
    if (!report)
        throw ApiError_1.ApiError.notFound("Report not found");
    return report;
}
async function listOrderChats(viewer) {
    const order = await loadOrder(viewer);
    return { items: await buildViews(viewer, order, await listRooms(viewer, order)) };
}
/** The newest page, the messages `after` a number (polling) or the page `before` one (scrolling up). */
async function readOrderChat(viewer, name, query) {
    const order = await loadOrder(viewer);
    const room = await findRoom(viewer, order, name);
    const forward = query.after !== undefined;
    const found = room.row
        ? await prisma_1.prisma.orderChatMessage.findMany({
            where: {
                chatId: room.row.id,
                ...(forward ? { seq: { gt: query.after } } : query.before !== undefined ? { seq: { lt: query.before } } : {}),
            },
            orderBy: { seq: forward ? "asc" : "desc" },
            take: PAGE_SIZE + 1,
        })
        : [];
    const page = found.slice(0, PAGE_SIZE);
    if (!forward)
        page.reverse();
    return {
        chat: (await buildViews(viewer, order, [room]))[0],
        messages: page.map((message) => messageView(message, viewer)),
        hasMore: found.length > PAGE_SIZE,
    };
}
async function markOrderChatRead(viewer, name, seq) {
    const order = await loadOrder(viewer);
    const { row } = await findRoom(viewer, order, name);
    const field = READ_FIELD[viewer.side];
    const upTo = Math.min(seq, row?.lastSeq ?? 0);
    if (row && upTo > row[field]) {
        // Only ever forward: two devices may report in any order.
        await prisma_1.prisma.orderChat.updateMany({ where: { id: row.id, [field]: { lt: upTo } }, data: { [field]: upTo } });
    }
    return { readSeq: Math.max(upTo, row?.[field] ?? 0) };
}
function sendOrderChatMessage(viewer, name, input) {
    return send(viewer, name, input);
}
function sendOrderChatPhoto(viewer, name, input) {
    return send(viewer, name, { ...input, text: PHOTO_TEXT });
}
async function send(viewer, name, input) {
    const order = await loadOrder(viewer);
    const room = await findRoom(viewer, order, name);
    const { side } = viewer;
    const sameMessage = (chatId) => prisma_1.prisma.orderChatMessage.findUnique({
        where: { chatId_side_clientMessageId: { chatId, side, clientMessageId: input.clientMessageId } },
    });
    const replay = (message) => {
        if (input.image ? !message.photoUrl : message.photoUrl || message.body !== input.text) {
            throw ApiError_1.ApiError.conflict("This message ID was already used for different text", { code: "CHAT_MESSAGE_ID_REUSED" });
        }
        return messageView(message, viewer);
    };
    // Before anything else: a retry of a message that did arrive is not refused because the chat
    // closed in between.
    const earlier = room.row ? await sameMessage(room.row.id) : null;
    if (earlier)
        return replay(earlier);
    const end = closesAt(room.kind, order);
    if (!room.current || (end && end.getTime() <= Date.now())) {
        throw ApiError_1.ApiError.conflict("This chat is closed", { code: "CHAT_CLOSED" });
    }
    if (input.image)
        await assertNotTooMany(prisma_1.prisma, room.row?.id, side);
    const author = viewer.side === "SHOP"
        ? await prisma_1.prisma.user.findUnique({ where: { id: viewer.userId }, select: { id: true, fullName: true } })
        : null;
    const key = { salesOrderId: order.id, kind: room.kind, driverId: room.driverId, assignmentKey: room.assignmentKey };
    const readField = READ_FIELD[side];
    const photoUrl = input.image ? await storePhoto(order.id, input.image) : null;
    let photoUsed = false;
    try {
        const { message, shouldNotify } = await prisma_1.prisma.$transaction(async (tx) => {
            const chat = await tx.orderChat.upsert({ where: { salesOrderId_kind_driverId_assignmentKey: key }, create: key, update: {} });
            const locked = await tx.orderChat.update({ where: { id: chat.id }, data: { lastSeq: { increment: 0 } } });
            // Check after the first write acquires the SQLite write lock, so reassignment,
            // cancellation, or another send cannot slip between validation and insertion.
            const current = await tx.salesOrder.findUniqueOrThrow({ where: { id: order.id }, select: orderSelect });
            const assignmentChanged = room.driverId && (current.assignedDriverId !== room.driverId || current.assignedAt?.getTime() !== order.assignedAt?.getTime());
            if (assignmentChanged && side === "DRIVER")
                throw ApiError_1.ApiError.notFound("This order is no longer assigned to you");
            const existing = await tx.orderChatMessage.findUnique({
                where: { chatId_side_clientMessageId: { chatId: chat.id, side, clientMessageId: input.clientMessageId } },
            });
            if (existing) {
                replay(existing);
                return { message: existing, shouldNotify: false };
            }
            const currentEnd = closesAt(room.kind, current);
            if (assignmentChanged || (currentEnd && currentEnd.getTime() <= Date.now())) {
                throw ApiError_1.ApiError.conflict("This chat is closed", { code: "CHAT_CLOSED" });
            }
            await assertNotTooMany(tx, chat.id, side);
            const seq = locked.lastSeq + 1;
            // Writing is reading what came before.
            await tx.orderChat.update({ where: { id: chat.id }, data: { lastSeq: seq, [readField]: seq } });
            const previous = await tx.orderChatMessage.findUnique({ where: { chatId_seq: { chatId: chat.id, seq: seq - 1 } } });
            const created = await tx.orderChatMessage.create({
                data: {
                    chatId: chat.id,
                    seq,
                    side,
                    authorUserId: author?.id ?? null,
                    authorName: author?.fullName ?? null,
                    body: input.text,
                    photoUrl,
                    clientMessageId: input.clientMessageId,
                },
            });
            return {
                message: created,
                shouldNotify: locked[READ_FIELD[otherSide(room.kind, side)]] >= seq - 1 ||
                    Date.now() - (previous?.createdAt.getTime() ?? 0) > QUIET_AFTER_PUSH_MS,
            };
        });
        photoUsed = message.photoUrl === photoUrl;
        if (shouldNotify)
            tellOtherSide(order, room, side);
        return messageView(message, viewer);
    }
    catch (error) {
        if (error instanceof client_1.Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
            // The same message arrived twice at the same moment.
            const chat = await prisma_1.prisma.orderChat.findUnique({ where: { salesOrderId_kind_driverId_assignmentKey: key } });
            const existing = chat && (await sameMessage(chat.id));
            if (existing)
                return replay(existing);
        }
        throw error;
    }
    finally {
        // Not sent after all (closed meanwhile), or a second try that arrived first.
        if (photoUrl && !photoUsed) {
            void dropUnsentPhoto(photoUrl).catch((error) => console.warn(`[order-chat] Could not remove an unsent photo of order ${order.id}`, error));
        }
    }
}
async function assertNotTooMany(db, chatId, side) {
    if (!chatId)
        return;
    const recent = await db.orderChatMessage.count({ where: { chatId, side, createdAt: { gt: new Date(Date.now() - 60_000) } } });
    if (recent >= MAX_MESSAGES_PER_MINUTE) {
        throw new ApiError_1.ApiError(429, "Too many messages at once. Please wait a moment.", { code: "TOO_MANY_MESSAGES" });
    }
}
/** Looks first: a save whose answer got lost did happen. */
async function dropUnsentPhoto(photoUrl) {
    if (await prisma_1.prisma.orderChatMessage.findFirst({ where: { photoUrl }, select: { id: true } }))
        return;
    await (0, uploads_service_1.deleteCloudinaryImage)(photoUrl);
}
async function storePhoto(orderId, image) {
    const { url } = await (0, uploads_service_1.uploadImageToCloudinary)({
        fileBuffer: await (0, evidenceImage_1.normalizeEvidenceImage)(image),
        originalFilename: "chat-photo.jpg",
        scope: "general",
        ownerId: orderId,
        chatPhoto: true,
    });
    return url;
}
/** Says that there is a message, not what it says: it shows on a locked phone. */
function tellOtherSide(order, { kind, room }, from) {
    const to = otherSide(kind, from);
    const payload = {
        title: "New order message",
        body: "Open NearCart to read and reply.",
        // Not `salesOrderId` for the driver: installed driver apps show an offer card for that.
        data: { type: "CHAT_MESSAGE", [to === "DRIVER" ? "chatOrderId" : "salesOrderId"]: order.id, chatRoom: room },
        channelId: "order_alert",
    };
    const sent = to === "SHOP"
        ? (0, push_notification_service_1.sendPushToOrgStaff)(order.organizationId, payload, { branchId: order.branchId })
        : to === "DRIVER"
            ? (0, push_notification_service_1.sendPushToDriver)(order.assignedDriverId, payload)
            : (0, order_event_webhook_service_1.notifyOrderEvent)({
                externalOrderId: order.externalOrderId,
                status: order.status,
                eventType: "CHAT_MESSAGE",
                chat: { room, senderName: null },
            });
    void sent.catch((error) => console.warn(`[order-chat] Failed to notify ${to} about order ${order.id}`, error));
}
/** Unread messages per order for list badges. Orders without any are left out. */
async function countUnreadChats(side, orders, driverId) {
    const result = new Map();
    if (orders.length === 0)
        return result;
    const rows = await prisma_1.prisma.orderChat.findMany({
        where: {
            salesOrderId: { in: orders.map((order) => order.id) },
            kind: { in: KINDS[side] },
            ...(driverId ? { driverId } : {}),
        },
        include: { salesOrder: { select: { assignedAt: true, assignedDriverId: true } } },
    });
    for (const row of rows) {
        if (side === "DRIVER" && (row.salesOrder.assignedDriverId !== driverId || row.assignmentKey !== (0, driverAssignment_1.driverAssignmentKey)(row.salesOrder.assignedAt)))
            continue;
        const unread = row.lastSeq - row[READ_FIELD[side]];
        if (unread > 0)
            result.set(row.salesOrderId, (result.get(row.salesOrderId) ?? 0) + unread);
    }
    return result;
}
