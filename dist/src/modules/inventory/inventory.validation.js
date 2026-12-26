"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.dateShelfSchema = exports.clearExpiringSchema = exports.expiringQuerySchema = exports.createAdjustmentSchema = exports.inventoryLedgerQuerySchema = exports.inventoryBalanceQuerySchema = void 0;
const client_1 = require("@prisma/client");
const zod_1 = require("zod");
const validation_1 = require("../../utils/validation");
exports.inventoryBalanceQuerySchema = validation_1.paginationQuerySchema.extend({
    branchId: validation_1.optionalTrimmedString,
    productId: validation_1.optionalTrimmedString,
    variantId: validation_1.optionalTrimmedString,
    // strictBooleanQueryParam (not z.coerce.boolean()): the latter treats the query string
    // "false" as truthy, silently inverting an explicit ?lowStock=false filter.
    lowStock: validation_1.strictBooleanQueryParam,
    // "id" = stable order for bulk reads that page through every row (the Partner app's stock map):
    // the default most-recently-moved order shifts while stock changes, so a row moved to page 1
    // after page 1 was read would be skipped. Defaults to "recent" (unchanged behaviour).
    sort: zod_1.z.enum(["recent", "id"]).optional(),
});
exports.inventoryLedgerQuerySchema = validation_1.paginationQuerySchema.extend({
    search: validation_1.optionalTrimmedString,
    branchId: validation_1.optionalTrimmedString,
    productId: validation_1.optionalTrimmedString,
    variantId: validation_1.optionalTrimmedString,
    movementType: zod_1.z.nativeEnum(client_1.StockMovementType).optional(),
    startDate: validation_1.optionalDateInputSchema,
    endDate: validation_1.optionalDateInputSchema,
});
exports.createAdjustmentSchema = zod_1.z.object({
    branchId: validation_1.trimmedString,
    variantId: validation_1.trimmedString,
    quantity: validation_1.decimalInputSchema,
    direction: zod_1.z.enum(["IN", "OUT"]),
    note: validation_1.trimmedString,
    unitCost: validation_1.decimalInputSchema.optional(),
    batchNumber: validation_1.optionalTrimmedString,
    expiryDate: validation_1.optionalDateInputSchema,
    manufactureDate: validation_1.optionalDateInputSchema,
});
exports.expiringQuerySchema = zod_1.z.object({
    branchId: validation_1.optionalTrimmedString,
    days: zod_1.z.coerce.number().int().min(0).max(365).default(30),
});
exports.clearExpiringSchema = zod_1.z.object({ removed: zod_1.z.number().min(0).max(100_000) });
exports.dateShelfSchema = zod_1.z.object({ branchId: validation_1.trimmedString, variantId: validation_1.trimmedString, expiryDate: zod_1.z.coerce.date() });
