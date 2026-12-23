"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.parseAddItems = parseAddItems;
exports.isAddingItems = isAddingItems;
exports.notAddingItemsWhere = notAddingItemsWhere;
exports.buildAddItemsView = buildAddItemsView;
function parseAddItems(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value))
        return null;
    const candidate = value;
    return candidate.state && candidate.until ? candidate : null;
}
function isAddingItems(order, now = Date.now()) {
    return order.addItemsUntil !== null && order.addItemsUntil.getTime() > now;
}
/** Prisma filter for "the customer is not adding items right now"; spread into an atomic claim. */
function notAddingItemsWhere(now = new Date()) {
    return { OR: [{ addItemsUntil: null }, { addItemsUntil: { lte: now } }] };
}
/** What the Partner apps show: a countdown while waiting, and what was added afterwards. */
function buildAddItemsView(order) {
    const info = parseAddItems(order.addItems);
    const waiting = order.status === "PENDING" && isAddingItems(order);
    return {
        addingItems: waiting
            ? { until: order.addItemsUntil.toISOString(), secondsLeft: Math.ceil((order.addItemsUntil.getTime() - Date.now()) / 1000) }
            : null,
        addedItems: info?.state === "ADDED" && info.lines
            ? info.lines.map((line) => ({
                productId: line.inventoryProductId,
                variantId: line.inventoryVariantId,
                name: typeof line.display?.name === "string" ? line.display.name : null,
                quantity: line.quantity,
            }))
            : null,
    };
}
