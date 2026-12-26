"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.findReplacements = findReplacements;
exports.resolveReplacements = resolveReplacements;
/** "We don't have that, but take this instead": what a shop can offer for an item it is short of. */
const client_1 = require("@prisma/client");
const prisma_1 = require("../../config/prisma");
const ApiError_1 = require("../../utils/ApiError");
const RESULT_LIMIT = 20;
const CANDIDATE_LIMIT = 300;
const GENERIC_SIZES = new Set(["default", "piece", "pieces", "pcs", "pc", "nos", "unit", "units", "each"]);
const words = (text) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 1);
/** What this branch sells and has: active, priced, and in stock (or not counted at all). */
async function sellableVariants(order, where, take) {
    const variants = await prisma_1.prisma.productVariant.findMany({
        where: {
            organizationId: order.organizationId,
            deletedAt: null,
            isActive: true,
            sellingPrice: { gte: 0.5 },
            id: { notIn: order.items.map((item) => item.variantId) },
            ...where,
        },
        select: {
            id: true, name: true, sellingPrice: true, mrp: true, imageUrl: true,
            unit: { select: { name: true } },
            product: {
                select: {
                    id: true, name: true, imageUrl: true, trackInventory: true, categoryId: true,
                    brand: { select: { name: true } },
                },
            },
            balances: { where: { branchId: order.branchId }, select: { onHand: true, reserved: true } },
        },
        orderBy: [{ product: { name: "asc" } }, { id: "asc" }],
        take,
    });
    return variants.flatMap(({ product, balances, ...variant }) => {
        const stockLeft = product.trackInventory
            ? Math.floor(Number(balances[0]?.onHand ?? 0) - Number(balances[0]?.reserved ?? 0))
            : null;
        if (stockLeft !== null && stockLeft < 1)
            return [];
        const size = [variant.name, variant.unit?.name].find((text) => text && !GENERIC_SIZES.has(text.toLowerCase()) && !text.toLowerCase().startsWith(product.name.toLowerCase()));
        return [{
                productId: product.id,
                variantId: variant.id,
                categoryId: product.categoryId,
                name: product.name,
                variantName: variant.name,
                size: size ?? null,
                brand: product.brand?.name ?? null,
                imageUrl: variant.imageUrl ?? product.imageUrl,
                unitPrice: Math.round(Number(variant.sellingPrice)),
                mrp: variant.mrp == null ? null : Math.round(Number(variant.mrp)),
                /** Null when the shop keeps no count. */
                stockLeft,
            }];
    });
}
const activeProduct = { deletedAt: null, status: client_1.ProductStatus.ACTIVE, shopOnly: false };
/** Without a search: other sizes, then its category, then the ones next to it; likest name and closest price first. */
async function findReplacements(organizationId, orderId, itemId, search) {
    const order = await prisma_1.prisma.salesOrder.findFirst({
        where: { id: orderId, organizationId },
        select: {
            organizationId: true, branchId: true,
            items: { select: { id: true, variantId: true, productNameSnapshot: true, quantity: true, unitPrice: true, product: { select: { id: true, categoryId: true, category: { select: { parentId: true } } } } } },
        },
    });
    const item = order?.items.find((entry) => entry.id === itemId);
    if (!order || !item)
        throw ApiError_1.ApiError.notFound("This item is not part of this order");
    const asked = words(search ?? "");
    if (asked.length > 0) {
        const matching = asked.map((word) => ({ OR: [{ name: { contains: word } }, { brand: { name: { contains: word } } }] }));
        return (await sellableVariants(order, { product: { ...activeProduct, AND: matching } }, CANDIDATE_LIMIT)).slice(0, RESULT_LIMIT);
    }
    const { id: productId, categoryId, category } = item.product;
    const candidates = await sellableVariants(order, { product: { ...activeProduct, OR: [{ id: productId }, ...(categoryId ? [{ categoryId }] : []), ...(category?.parentId ? [{ category: { parentId: category.parentId } }] : [])] } }, CANDIDATE_LIMIT);
    const wanted = new Set(words(item.productNameSnapshot));
    const price = Number(item.unitPrice);
    const rank = (candidate) => [
        candidate.productId === productId ? 0 : candidate.categoryId === categoryId ? 1 : 2,
        -words(candidate.name).filter((word) => wanted.has(word)).length,
        Math.abs(candidate.unitPrice - price),
    ];
    return candidates
        .map((candidate) => ({ candidate, order: rank(candidate) }))
        .sort((a, b) => a.order[0] - b.order[0] || a.order[1] - b.order[1] || a.order[2] - b.order[2])
        .slice(0, RESULT_LIMIT)
        .map(({ candidate }) => candidate);
}
/** The shop's choices, checked and with today's price. */
async function resolveReplacements(order, items) {
    const chosen = items.flatMap(({ replacement, ...item }) => (replacement ? [{ ...item, replacement }] : []));
    if (chosen.length === 0)
        return [];
    const ids = chosen.map(({ replacement }) => replacement.variantId);
    if (new Set(ids).size < ids.length)
        throw ApiError_1.ApiError.badRequest("Offer each item only once");
    const sellable = new Map((await sellableVariants(order, { AND: [{ id: { in: ids } }], product: activeProduct }, ids.length)).map((variant) => [variant.variantId, variant]));
    return chosen.map(({ salesOrderItemId, availableQuantity, replacement }) => {
        const item = order.items.find((entry) => entry.id === salesOrderItemId);
        if (!item)
            throw ApiError_1.ApiError.badRequest("One of the items in this proposal is not part of this order");
        if (Number(availableQuantity) >= Number(item.quantity)) {
            throw ApiError_1.ApiError.badRequest(`You have all of ${item.productNameSnapshot}, so there is nothing to replace`);
        }
        const variant = sellable.get(replacement.variantId);
        if (!variant)
            throw ApiError_1.ApiError.badRequest(`What you offer instead of ${item.productNameSnapshot} is already in this order or out of stock`);
        if (variant.stockLeft !== null && variant.stockLeft < replacement.quantity) {
            throw ApiError_1.ApiError.badRequest(`You only have ${variant.stockLeft} of ${variant.name}`);
        }
        const { categoryId: _category, stockLeft: _stock, ...display } = variant;
        return {
            ...display,
            itemId: item.id,
            forName: item.productNameSnapshot,
            quantity: replacement.quantity,
            lineTotal: replacement.quantity * variant.unitPrice,
            accepted: null,
        };
    });
}
