"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.partialFulfilmentResponseSchema = exports.organizationParamSchema = exports.organizationBranchParamSchema = exports.organizationExternalOrderIdParamSchema = exports.externalOrderIdParamSchema = exports.createBridgedSalesOrderSchema = exports.marketplaceAvailabilitySchema = exports.marketplaceScopedQuerySchema = exports.marketplaceCatalogQuerySchema = exports.marketplaceOrganizationsQuerySchema = void 0;
const zod_1 = require("zod");
const validation_1 = require("../../utils/validation");
exports.marketplaceOrganizationsQuerySchema = zod_1.z.object({
    search: validation_1.optionalTrimmedString,
    lang: validation_1.optionalTrimmedString,
});
exports.marketplaceCatalogQuerySchema = validation_1.paginationQuerySchema.extend({
    branchId: validation_1.trimmedString,
    category: validation_1.optionalTrimmedString,
    brand: validation_1.optionalTrimmedString,
    // strictBooleanQueryParam (not z.coerce.boolean()): the latter treats the query string
    // "false" as truthy (Boolean("false") === true), which would silently invert an explicit
    // `inStockOnly=false` from a caller instead of respecting it.
    inStockOnly: validation_1.strictBooleanQueryParam,
    sort: zod_1.z.enum(["featured", "name-asc", "price-asc", "price-desc", "newest"]).default("featured"),
    lang: validation_1.optionalTrimmedString,
});
exports.marketplaceScopedQuerySchema = zod_1.z.object({
    branchId: validation_1.trimmedString,
    lang: validation_1.optionalTrimmedString,
});
exports.marketplaceAvailabilitySchema = zod_1.z.object({
    branchId: validation_1.trimmedString,
    items: zod_1.z
        .array(zod_1.z.object({
        productId: validation_1.trimmedString,
        // Nullable: NearCart sends `variantId: item.variantId || null` for cart items that
        // weren't validated against a specific variant (public-storefront.service.ts) — the same
        // pattern as `inventoryVariantId` in the bridged sales-order schema below.
        // optionalTrimmedString would reject a literal `null` (only string | undefined pass
        // z.string().optional()), rejecting this exact real request shape with a 400.
        variantId: validation_1.nullableTrimmedString,
        quantity: zod_1.z.coerce.number().positive(),
    }))
        .min(1),
    lang: validation_1.optionalTrimmedString,
});
const bridgedSalesOrderCustomerSchema = zod_1.z.object({
    name: validation_1.trimmedString,
    phone: validation_1.trimmedString,
    addressLine: validation_1.optionalTrimmedString,
    // .nullable() matters here: NearCart sends `latitude: order.latitude` verbatim, which is a
    // nullable column (unknown location) — without .nullable(), z.coerce.number() would coerce a
    // literal `null` to 0 (Number(null) === 0) instead of rejecting/preserving it as unknown.
    latitude: zod_1.z.coerce.number().min(-90).max(90).nullable().optional(),
    longitude: zod_1.z.coerce.number().min(-180).max(180).nullable().optional(),
});
const bridgedSalesOrderItemSchema = zod_1.z.object({
    inventoryProductId: validation_1.trimmedString,
    // Nullable: NearCart sends `inventoryVariantId: item.inventoryVariantId ?? null` for cart items
    // that were validated without pinning a specific variant (see NearCart's
    // public-storefront.service.ts: `variantId: item.variantId || null`). When absent, the service
    // resolves the product's default/first variant instead of requiring an exact id match.
    inventoryVariantId: validation_1.nullableTrimmedString,
    quantity: validation_1.decimalInputSchema,
    unitPrice: validation_1.decimalInputSchema,
});
// Money facts NearCart charged the customer (delivery fee, discount, payment method/status, what
// the customer actually owes). Persisted verbatim under `SalesOrder.deliveryAddress.payment` — see
// utils/orderPayment.ts for why it rides in that Json column and how `amountToCollect` is derived
// from it. Every field is optional so an older NearCart deployment that doesn't send (all of) it
// keeps working; values that ARE sent are strictly typed (closed enums, finite non-negative
// numbers — deliberately NOT z.coerce, which would turn a literal `null` into 0 rupees) so a
// malformed money block fails the push loudly (NearCart marks the sync FAILED and retries) rather
// than being stored as garbage a driver then collects against. Unknown keys are stripped, not
// rejected, so a future NearCart adding a field can't start failing every order push.
const moneyAmountSchema = zod_1.z.number().finite().nonnegative();
const bridgedSalesOrderPaymentSchema = zod_1.z.object({
    method: zod_1.z.enum(["COD", "ONLINE", "PAY_ON_PICKUP"]).optional(),
    status: zod_1.z.enum(["PENDING", "PAID", "FAILED", "REFUNDED"]).optional(),
    itemTotal: moneyAmountSchema.optional(),
    deliveryFee: moneyAmountSchema.optional(),
    weatherSurchargeFee: moneyAmountSchema.optional(),
    discountTotal: moneyAmountSchema.optional(),
    loyaltyDiscount: moneyAmountSchema.optional(),
    couponCode: zod_1.z.string().trim().min(1).max(64).optional(),
    amountPayable: moneyAmountSchema.optional(),
    currency: zod_1.z.string().trim().min(1).max(8).optional(),
});
exports.createBridgedSalesOrderSchema = zod_1.z.object({
    branchId: validation_1.trimmedString,
    externalOrderId: validation_1.trimmedString,
    externalOrderNumber: validation_1.optionalTrimmedString,
    customer: bridgedSalesOrderCustomerSchema,
    items: zod_1.z.array(bridgedSalesOrderItemSchema).min(1),
    // Nullable: NearCart's Order.notes column is `String?` — a caller forwarding it verbatim would
    // send a literal `null` when no notes were given, which optionalTrimmedString would reject.
    notes: validation_1.nullableTrimmedString,
    payment: bridgedSalesOrderPaymentSchema.nullable().optional(),
    // Delivery batching (2026-09-26). All optional so older NearCart builds keep working:
    // checkoutGroupId = one checkout's per-shop orders; combinedDelivery = NearCart priced this
    // order as part of one shared trip with its group siblings; deliverySpeed SAVER = the customer
    // opted in to sharing the driver with other customers for a cheaper fee.
    delivery: zod_1.z
        .object({
        checkoutGroupId: zod_1.z.string().trim().min(1).max(64).nullable().optional(),
        combinedDelivery: zod_1.z.boolean().optional(),
        deliverySpeed: zod_1.z.enum(["STANDARD", "SAVER"]).optional(),
    })
        .nullable()
        .optional(),
});
exports.externalOrderIdParamSchema = zod_1.z.object({
    externalOrderId: validation_1.trimmedString,
});
exports.organizationExternalOrderIdParamSchema = zod_1.z.object({
    organizationId: validation_1.trimmedString,
    externalOrderId: validation_1.trimmedString,
});
exports.organizationBranchParamSchema = zod_1.z.object({
    organizationId: validation_1.trimmedString,
    branchId: validation_1.trimmedString,
});
exports.organizationParamSchema = zod_1.z.object({
    organizationId: validation_1.trimmedString,
});
/**
 * The customer's answer to a shop's partial-fulfilment proposal. `accepted` is the whole
 * contract; `revisedPayment` is an optional correction from NearCart for the cases where its own
 * coupon/loyalty rules change the bill beyond the pure item-total reduction this backend can
 * compute on its own (most importantly: a coupon whose minimum spend no longer holds has to be
 * dropped, which pushes the amount payable back UP). Without it we fall back to the proposal's
 * own `proposedAmountPayable`, so an older NearCart keeps working.
 */
const revisedPaymentSchema = zod_1.z.object({
    discountTotal: moneyAmountSchema.optional(),
    loyaltyDiscount: moneyAmountSchema.optional(),
    couponCode: zod_1.z.string().trim().min(1).max(64).nullable().optional(),
    amountPayable: moneyAmountSchema.optional(),
});
exports.partialFulfilmentResponseSchema = zod_1.z.object({
    accepted: zod_1.z.boolean(),
    revisedPayment: revisedPaymentSchema.nullable().optional(),
});
