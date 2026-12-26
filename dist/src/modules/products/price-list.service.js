"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.MAX_PRICE_LIST_LINES = void 0;
exports.readPriceList = readPriceList;
exports.applyPriceList = applyPriceList;
const client_1 = require("@prisma/client");
const prisma_1 = require("../../config/prisma");
const ApiError_1 = require("../../utils/ApiError");
const decimal_1 = require("../../utils/decimal");
const guards_1 = require("../../utils/guards");
const json_1 = require("../../utils/json");
const looseSizes_1 = require("../../utils/looseSizes");
const spreadsheet_1 = require("../../utils/spreadsheet");
const inventory_service_1 = require("../inventory/inventory.service");
const master_catalog_cart_service_1 = require("../master-catalog/master-catalog.cart.service");
const price_list_columns_1 = require("./price-list.columns");
const products_service_1 = require("./products.service");
exports.MAX_PRICE_LIST_LINES = 3000;
const NOTE = "From a price list";
/** Everything the shop sells, to look up by barcode, code or name. */
async function loadShopItems(organizationId, branchId) {
    const variants = await prisma_1.prisma.productVariant.findMany({
        where: { organizationId, deletedAt: null, isActive: true, product: { deletedAt: null, status: { not: client_1.ProductStatus.ARCHIVED } } },
        select: {
            id: true, name: true, sku: true, barcode: true, sellingPrice: true, mrp: true, costPrice: true, productId: true, stockVariantId: true,
            product: { select: { name: true, trackInventory: true } },
            balances: { where: { branchId }, select: { onHand: true } },
        },
    });
    const sizes = new Map();
    for (const { productId } of variants)
        sizes.set(productId, (sizes.get(productId) ?? 0) + 1);
    const byBarcode = new Map();
    const byCode = new Map();
    const byId = new Map();
    const byName = new Map();
    const addName = (text, item) => {
        const key = (0, price_list_columns_1.nameKey)(text);
        const known = byName.get(key);
        if (key)
            byName.set(key, known && known !== item ? "SEVERAL" : item);
    };
    for (const variant of variants) {
        const size = /^(default|standard)$/i.test(variant.name) || variant.name === variant.product.name ? "" : variant.name;
        const item = {
            variantId: variant.id, name: variant.product.name, size,
            price: variant.sellingPrice.toNumber(), mrp: variant.mrp?.toNumber() ?? null, cost: variant.costPrice.toNumber(),
            follows: Boolean(variant.stockVariantId),
            stock: variant.product.trackInventory ? (variant.balances[0]?.onHand.toNumber() ?? 0) : null,
        };
        byId.set(variant.id, item);
        if (variant.barcode)
            byBarcode.set(variant.barcode, item);
        byCode.set(variant.sku.toLowerCase(), item);
        addName(`${variant.product.name} ${size}`, item);
        // The size may be left out when there is only one.
        if (size && sizes.get(variant.productId) === 1)
            addName(variant.product.name, item);
    }
    return { byBarcode, byCode, byId, byName };
}
async function loadCatalogByBarcode(barcodes) {
    const found = new Map();
    for (let i = 0; i < barcodes.length; i += 500) {
        const templates = await prisma_1.prisma.masterCatalogVariantTemplate.findMany({
            where: { barcode: { in: barcodes.slice(i, i + 500) }, isActive: true, masterItem: { isActive: true } },
            select: { id: true, name: true, barcode: true, masterItem: { select: { id: true, canonicalName: true } } },
        });
        for (const { id, name, barcode, masterItem } of templates) {
            found.set(barcode, { masterItemId: masterItem.id, variantTemplateId: id, name: masterItem.canonicalName, size: name });
        }
    }
    return found;
}
/**
 * Reads the file and says what it would change, line by line; nothing is saved. A line belongs to a
 * product by barcode, by code, or by exactly the same words. Never by a guess: a wrong match would
 * put one product's price on another.
 */
async function readPriceList(organizationId, branchId, file, chosen) {
    await (0, guards_1.assertBranchInOrg)(prisma_1.prisma, organizationId, branchId);
    const rows = (0, spreadsheet_1.readSpreadsheet)(file, exports.MAX_PRICE_LIST_LINES + 21);
    if (!rows.some((row) => row.length > 0))
        throw ApiError_1.ApiError.badRequest("There is nothing in this file.");
    const { headerRow, columns: found } = (0, price_list_columns_1.findColumns)(rows);
    const columns = chosen ?? found;
    const width = Math.max(...rows.slice(0, 30).map((row) => row.length));
    const sample = rows.slice(headerRow + 1).find((row) => row.length > 0) ?? [];
    const headings = Array.from({ length: width }, (_, index) => ({ title: rows[headerRow]?.[index] || `Column ${index + 1}`, example: sample[index] ?? "" }));
    const canMatch = [columns.name, columns.barcode, columns.code].some((column) => column !== undefined);
    const hasAmounts = [columns.price, columns.mrp, columns.stock].some((column) => column !== undefined);
    // The shop says which column is which; the app shows these headings.
    if (!canMatch || !hasAmounts)
        return { headings, columns, lines: [], needsColumns: true, cutOff: false };
    const shop = await loadShopItems(organizationId, branchId);
    const seen = new Map();
    const data = rows.slice(headerRow + 1);
    const lines = data.slice(0, exports.MAX_PRICE_LIST_LINES).flatMap((row, index) => {
        const cell = (field) => (columns[field] === undefined ? "" : (row[columns[field]] ?? ""));
        const barcode = (0, price_list_columns_1.readBarcode)(cell("barcode"));
        const name = cell("name").slice(0, 200);
        const size = cell("size").slice(0, 100);
        const code = cell("code").toLowerCase();
        if (!name && !barcode && !code)
            return [];
        const amounts = { price: (0, price_list_columns_1.readAmount)(cell("price")), mrp: (0, price_list_columns_1.readAmount)(cell("mrp")), cost: (0, price_list_columns_1.readAmount)(cell("cost")), stock: (0, price_list_columns_1.readAmount)(cell("stock")) };
        // "Total", a page number, a group name between the products.
        if (Object.values(amounts).every((amount) => amount === null))
            return [];
        if (!barcode && /^(grand |sub ?)?total\b/i.test(name))
            return [];
        const byName = shop.byName.get((0, price_list_columns_1.nameKey)(`${name} ${size}`));
        const match = (barcode && shop.byBarcode.get(barcode)) || (code && shop.byCode.get(code)) || (name && byName !== "SEVERAL" && byName) || null;
        const notes = [];
        // Only an MRP in the list: that is the price.
        const price = positive(amounts.price) ?? (columns.price === undefined ? positive(amounts.mrp) : null);
        const mrp = positive(amounts.mrp);
        let problem = null;
        const limit = mrp ?? match?.mrp ?? null;
        if (price !== null && limit !== null && price > limit)
            problem = `The price ₹${price} is above the MRP ₹${limit}.`;
        if (!match && byName === "SEVERAL")
            problem ??= "You have more than one product with this name.";
        if (match?.follows)
            problem ??= looseSizes_1.SIZE_PRICE_MESSAGE;
        if (!match && !name)
            problem ??= "You don't have this product, and the list has no name for it.";
        if (!match && price === null)
            problem ??= "No price for this new product.";
        if (amounts.stock !== null && amounts.stock < 0)
            notes.push("The stock is below 0 in the file, so it is left as it is.");
        if (match?.stock === null && amounts.stock !== null)
            notes.push("You don't count the stock of this product.");
        const key = match?.variantId ?? barcode ?? (0, price_list_columns_1.nameKey)(`${name} ${size}`);
        const earlier = seen.get(key);
        if (earlier)
            problem ??= `The same product as line ${earlier}.`;
        else
            seen.set(key, headerRow + index + 2);
        return [{
                line: headerRow + index + 2, name, size, barcode, price, mrp,
                cost: positive(amounts.cost),
                stock: amounts.stock !== null && amounts.stock >= 0 && match?.stock !== null ? amounts.stock : null,
                match, catalogName: null, problem, note: notes[0] ?? null,
            }];
    });
    const catalog = await loadCatalogByBarcode([...new Set(lines.flatMap((line) => (!line.match && line.barcode ? [line.barcode] : [])))]);
    for (const line of lines) {
        const entry = !line.match && line.barcode ? catalog.get(line.barcode) : undefined;
        if (entry) {
            line.catalogName = `${entry.name} ${entry.size}`.trim();
            if (line.problem?.startsWith("You don't have"))
                line.problem = null;
        }
    }
    return { headings, columns, lines, needsColumns: false, cutOff: data.slice(exports.MAX_PRICE_LIST_LINES).some((row) => row.length > 0) };
}
const positive = (amount) => (amount !== null && amount > 0 ? Math.round(amount * 100) / 100 : null);
/** Saves the lines the shop ticked. A line that can't be saved is named; the others are saved. Sending the same lines again changes nothing. */
async function applyPriceList(organizationId, actorUserId, branchId, lines, localeContext) {
    await (0, guards_1.assertBranchInOrg)(prisma_1.prisma, organizationId, branchId);
    const [shop, catalog] = await Promise.all([
        loadShopItems(organizationId, branchId),
        loadCatalogByBarcode(lines.flatMap((line) => (!line.variantId && line.barcode ? [line.barcode] : []))),
    ]);
    const failed = [];
    const fail = (line, error) => {
        if (!(error instanceof ApiError_1.ApiError))
            console.warn("[price-list] line not saved:", error);
        failed.push({ line: line.line, message: error instanceof ApiError_1.ApiError ? error.message : "Not saved. Try again." });
    };
    let added = 0;
    const known = [];
    for (const line of lines) {
        // A new product sent twice is there the second time.
        const byName = line.name ? shop.byName.get((0, price_list_columns_1.nameKey)(`${line.name} ${line.size}`)) : undefined;
        const item = line.variantId ? shop.byId.get(line.variantId) : ((line.barcode && shop.byBarcode.get(line.barcode)) || (byName !== "SEVERAL" && byName) || undefined);
        if (item)
            known.push({ line, item });
        else if (line.variantId)
            fail(line, ApiError_1.ApiError.badRequest("This product is gone."));
        else {
            try {
                await addProduct(line);
                added += 1;
            }
            catch (error) {
                fail(line, error);
            }
        }
    }
    const changes = known.flatMap(({ line, item }) => {
        if (item.follows) {
            fail(line, ApiError_1.ApiError.badRequest(looseSizes_1.SIZE_PRICE_MESSAGE));
            return [];
        }
        const price = line.price ?? item.price;
        const mrp = line.mrp ?? item.mrp;
        if (line.price !== null && line.price !== undefined && line.price < 1) {
            fail(line, ApiError_1.ApiError.badRequest("The price must be at least ₹1."));
            return [];
        }
        if (mrp !== null && mrp > 0 && price > mrp) {
            fail(line, ApiError_1.ApiError.badRequest(`The price ₹${price} is above the MRP ₹${mrp}.`));
            return [];
        }
        const before = { sellingPrice: item.price, mrp: item.mrp, costPrice: item.cost };
        const after = { sellingPrice: price, mrp, costPrice: line.cost ?? item.cost };
        return [{ line, item, before, after, isNew: JSON.stringify(before) !== JSON.stringify(after) }];
    });
    const priced = changes.filter((change) => change.isNew);
    if (priced.length > 0) {
        await prisma_1.prisma.$transaction(async (tx) => {
            for (const { item, after } of priced) {
                await tx.productVariant.updateMany({ where: { id: item.variantId, organizationId, deletedAt: null }, data: after });
            }
            await (0, looseSizes_1.copyPricesToSizes)(tx, priced.map(({ item }) => item.variantId));
            await tx.auditLog.createMany({
                data: priced.map(({ item, before, after }) => ({
                    organizationId, actorUserId, action: client_1.AuditAction.UPDATE, entityType: "ProductVariant", entityId: item.variantId,
                    before: (0, json_1.toJsonValue)(before), after: (0, json_1.toJsonValue)({ ...after, note: NOTE }),
                })),
            });
        }, { maxWait: 10_000, timeout: 30_000 });
    }
    const changed = new Set(priced.map(({ line }) => line.line));
    for (const { line, item } of changes) {
        if (line.stock === null || line.stock === undefined || item.stock === null)
            continue;
        const difference = (0, decimal_1.toDecimal)(line.stock).toDecimalPlaces(3).minus(item.stock);
        if (difference.isZero())
            continue;
        try {
            await (0, inventory_service_1.createAdjustment)(organizationId, actorUserId, {
                branchId, variantId: item.variantId, quantity: difference.abs().toString(), direction: difference.isPositive() ? "IN" : "OUT", note: NOTE,
            });
            changed.add(line.line);
        }
        catch (error) {
            changed.delete(line.line);
            fail(line, error);
        }
    }
    return { added, changed: changed.size, same: lines.length - added - changed.size - failed.length, failed };
    async function addProduct(line) {
        if (!line.price || line.price < 1)
            throw ApiError_1.ApiError.badRequest("The price must be at least ₹1.");
        if (line.mrp && line.price > line.mrp)
            throw ApiError_1.ApiError.badRequest(`The price ₹${line.price} is above the MRP ₹${line.mrp}.`);
        const entry = line.barcode ? catalog.get(line.barcode) : undefined;
        if (entry) {
            const { masterItemId, variantTemplateId } = entry;
            const { results } = await (0, master_catalog_cart_service_1.importMasterCatalogCart)(organizationId, actorUserId, {
                branchId, lines: [{ masterItemId, variantTemplateId, sellingPrice: line.price, mrp: line.mrp, costPrice: line.cost, openingStock: line.stock }],
            });
            if (results[0]?.status !== "ADDED")
                throw ApiError_1.ApiError.badRequest(results[0]?.reason ?? "Not saved. Try again.");
            return;
        }
        if (!line.name)
            throw ApiError_1.ApiError.badRequest("This product has no name.");
        const { variants } = await (0, products_service_1.createProduct)(organizationId, actorUserId, {
            name: line.name, productType: client_1.ProductType.SIMPLE, skipAutoTranslate: true,
            defaultVariant: {
                name: line.size || undefined, sku: line.barcode ?? `LIST-${Date.now().toString(36)}-${line.line}`.toUpperCase(), barcode: line.barcode ?? undefined,
                costPrice: line.cost ?? 0, sellingPrice: line.price, mrp: line.mrp ?? undefined,
            },
        }, localeContext);
        if (line.stock) {
            await (0, inventory_service_1.createAdjustment)(organizationId, actorUserId, { branchId, variantId: variants[0].id, quantity: new client_1.Prisma.Decimal(line.stock).toDecimalPlaces(3).toString(), direction: "IN", note: NOTE });
        }
    }
}
