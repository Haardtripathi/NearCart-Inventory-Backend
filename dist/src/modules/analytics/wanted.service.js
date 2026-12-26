"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getWanted = getWanted;
const env_1 = require("../../config/env");
const prisma_1 = require("../../config/prisma");
const ApiError_1 = require("../../utils/ApiError");
const master_catalog_service_1 = require("../master-catalog/master-catalog.service");
const analytics_shared_1 = require("./analytics.shared");
/**
 * "Customers are asking for": what customers near the shop searched and nobody had, matched to
 * catalog items the shop could add, and its own sold-out items customers wait for. NearCart only
 * tells words and numbers of customers, never who.
 */
const DEMAND_PATH = "/api/internal/shops/demand";
const TIMEOUT_MS = 8_000;
const ITEMS_PER_SEARCH = 3;
async function fetchDemand(organizationId, branchIds) {
    try {
        if (!env_1.env.NEARCART_SERVICE_URL || !env_1.env.MARKETPLACE_INTERNAL_TOKEN)
            throw new Error("NearCart URL or token not set");
        const url = new URL(DEMAND_PATH, env_1.env.NEARCART_SERVICE_URL);
        url.searchParams.set("organizationId", organizationId);
        if (branchIds)
            url.searchParams.set("branchIds", branchIds.join(","));
        const response = await fetch(url.toString(), {
            headers: { "x-internal-service-token": env_1.env.MARKETPLACE_INTERNAL_TOKEN },
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!response.ok)
            throw new Error(`NearCart answered ${response.status}`);
        return (await response.json()).item;
    }
    catch (error) {
        console.warn("[wanted] Could not ask NearCart", error instanceof Error ? error.message : error);
        throw ApiError_1.ApiError.serviceUnavailable("Couldn't reach NearCart. Try again.");
    }
}
async function getWanted(organizationId, branch, localeContext) {
    const branchIds = branch === undefined ? undefined : [branch].flat();
    if (branchIds?.length === 0)
        return { days: 0, searches: [], waiting: [] };
    const demand = await fetchDemand(organizationId, branchIds);
    const [itemsToAdd, waiting] = await Promise.all([
        (0, master_catalog_service_1.findMasterItemsToAdd)(organizationId, demand.searches.map((search) => search.term), localeContext, ITEMS_PER_SEARCH),
        describeWaiting(organizationId, branch, demand.waiting),
    ]);
    // "candle" and "candles" lead to the same item: one line, under the word most customers used.
    // Their numbers aren't added up, because it can be the same customer.
    const seen = new Set();
    const searches = demand.searches.flatMap((search, index) => {
        const items = itemsToAdd[index];
        if (items.length === 0 || seen.has(items[0].id))
            return [];
        seen.add(items[0].id);
        return { ...search, items };
    });
    return { days: demand.days, searches, waiting };
}
async function describeWaiting(organizationId, branch, waiting) {
    const variants = await prisma_1.prisma.productVariant.findMany({
        where: { id: { in: waiting.map((row) => row.variantId) }, organizationId, deletedAt: null, product: { deletedAt: null } },
        select: {
            id: true,
            name: true,
            imageUrl: true,
            product: { select: { id: true, name: true, imageUrl: true, hasVariants: true } },
            balances: { where: (0, analytics_shared_1.branchWhere)(branch), select: { onHand: true, reserved: true } },
        },
    });
    const byId = new Map(variants.map((variant) => [variant.id, variant]));
    return waiting.flatMap(({ variantId, customers }) => {
        const variant = byId.get(variantId);
        // Back in stock: NearCart is about to tell them.
        if (!variant || variant.balances.some((balance) => Number(balance.onHand) > Number(balance.reserved)))
            return [];
        return {
            productId: variant.product.id,
            variantId,
            productName: variant.product.name,
            variantName: variant.product.hasVariants ? variant.name : null,
            imageUrl: variant.imageUrl ?? variant.product.imageUrl,
            customers,
        };
    });
}
