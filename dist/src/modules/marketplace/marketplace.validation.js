"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.cancelBridgedSalesOrderBodySchema = exports.listingDecisionBodySchema = exports.adminAlertBodySchema = exports.shopOpenReminderBodySchema = exports.partialFulfilmentResponseSchema = exports.organizationParamSchema = exports.organizationBranchParamSchema = exports.organizationExternalOrderIdParamSchema = exports.externalOrderIdParamSchema = exports.orderFeedbackSchema = exports.deliveryDetailsSchema = exports.createBridgedSalesOrderSchema = exports.addItemsSchema = exports.photoItemsResponseSchema = exports.marketplaceAvailabilitySchema = exports.marketplaceScopedQuerySchema = exports.marketplaceSearchSchema = exports.marketplaceCatalogQuerySchema = exports.marketplaceOrganizationsQuerySchema = void 0;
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
    vegOnly: validation_1.strictBooleanQueryParam,
    sort: zod_1.z.enum(["featured", "name-asc", "price-asc", "price-desc", "newest"]).default("featured"),
    lang: validation_1.optionalTrimmedString,
});
exports.marketplaceSearchSchema = zod_1.z.object({
    shops: zod_1.z.array(zod_1.z.object({ organizationId: validation_1.trimmedString, branchId: validation_1.trimmedString })).min(1).max(50),
    search: zod_1.z.string().trim().min(1).max(200),
    limitPerShop: zod_1.z.number().int().min(1).max(50).default(8),
    inStockOnly: zod_1.z.boolean().default(true),
    vegOnly: zod_1.z.boolean().default(false),
});
exports.marketplaceScopedQuerySchema = zod_1.z.object({
    branchId: validation_1.trimmedString,
    lang: validation_1.optionalTrimmedString,
});
// `items` may be empty: a cart of photo items only still needs the shop/branch facts for its quote.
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
    })),
    lang: validation_1.optionalTrimmedString,
});
const customerKeySchema = zod_1.z.string().regex(/^[a-f0-9]{64}$/);
const bridgedSalesOrderCustomerSchema = zod_1.z.object({
    name: validation_1.trimmedString,
    phone: validation_1.trimmedString,
    addressLine: validation_1.optionalTrimmedString,
    // .nullable() matters here: NearCart sends `latitude: order.latitude` verbatim, which is a
    // nullable column (unknown location) — without .nullable(), z.coerce.number() would coerce a
    // literal `null` to 0 (Number(null) === 0) instead of rejecting/preserving it as unknown.
    latitude: zod_1.z.coerce.number().min(-90).max(90).nullable().optional(),
    longitude: zod_1.z.coerce.number().min(-180).max(180).nullable().optional(),
    /** Which NearCart account this is, as a hash. Same person, whatever name or phone they type. */
    key: customerKeySchema.optional(),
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
const bridgedPhotoItemSchema = zod_1.z.object({
    lineId: validation_1.trimmedString,
    note: zod_1.z.string().trim().max(500).nullable().optional(),
    quantity: zod_1.z.number().int().min(1).max(99),
    photos: zod_1.z.array(zod_1.z.string().url().max(500)).min(1).max(3),
});
exports.photoItemsResponseSchema = zod_1.z.object({
    acceptedLineIds: zod_1.z.array(validation_1.trimmedString).max(20),
});
exports.addItemsSchema = zod_1.z.discriminatedUnion("action", [
    zod_1.z.object({ action: zod_1.z.literal("start") }),
    zod_1.z.object({ action: zod_1.z.literal("cancel") }),
    zod_1.z.object({
        action: zod_1.z.literal("add"),
        requestId: zod_1.z.string().regex(/^[A-Za-z0-9_-]{8,80}$/),
        lines: zod_1.z
            .array(zod_1.z.object({
            itemId: validation_1.trimmedString,
            inventoryProductId: validation_1.trimmedString,
            inventoryVariantId: validation_1.trimmedString.nullable(),
            quantity: zod_1.z.number().int().positive().max(999),
            unitPrice: zod_1.z.number().positive(),
            display: zod_1.z.record(zod_1.z.string(), zod_1.z.unknown()).optional(),
        }))
            .min(1)
            .max(100),
    }),
]);
exports.createBridgedSalesOrderSchema = zod_1.z.object({
    branchId: validation_1.trimmedString,
    externalOrderId: validation_1.trimmedString,
    externalOrderNumber: validation_1.optionalTrimmedString,
    handoffExpiresAt: zod_1.z.string().datetime().optional(),
    customer: bridgedSalesOrderCustomerSchema,
    // May be empty when the order is made of photo items only (checked by the refine below).
    items: zod_1.z.array(bridgedSalesOrderItemSchema),
    photoItems: zod_1.z.array(bridgedPhotoItemSchema).max(10).optional(),
    // Nullable: NearCart's Order.notes column is `String?` — a caller forwarding it verbatim would
    // send a literal `null` when no notes were given, which optionalTrimmedString would reject.
    notes: validation_1.nullableTrimmedString,
    payment: bridgedSalesOrderPaymentSchema.nullable().optional(),
    wishes: zod_1.z
        .object({ ifMissing: zod_1.z.enum(["ASK", "SEND_REST"]).optional(), paysWith: zod_1.z.number().int().min(10).max(2000).nullable().optional() })
        .nullable()
        .optional(),
    // Delivery batching (2026-09-26). All optional so older NearCart builds keep working:
    // checkoutGroupId = one checkout's per-shop orders; combinedDelivery = NearCart priced this
    // order as part of one shared trip with its group siblings; deliverySpeed SAVER = the customer
    // opted in to sharing the driver with other customers for a cheaper fee.
    delivery: zod_1.z
        .object({
        checkoutGroupId: zod_1.z.string().trim().min(1).max(64).nullable().optional(),
        dispatchRecipientKey: zod_1.z.string().regex(/^[a-f0-9]{64}$/).optional(),
        combinedDelivery: zod_1.z.boolean().optional(),
        deliverySpeed: zod_1.z.enum(["STANDARD", "SAVER"]).optional(),
        // "Order for later": the hour the customer chose, and when the shop next looks at orders.
        deliverFrom: zod_1.z.string().datetime().optional(),
        deliverUntil: zod_1.z.string().datetime().optional(),
        shopAnswersAt: zod_1.z.string().datetime().optional(),
    })
        .refine((value) => Boolean(value.deliverFrom) === Boolean(value.deliverUntil), { message: "A delivery hour needs a start and an end" })
        .nullable()
        .optional(),
}).refine((value) => value.items.length > 0 || (value.photoItems?.length ?? 0) > 0, {
    message: "An order needs at least one item",
    path: ["items"],
});
/** The customer corrects flat, landmark, phone or note while the order runs. The place on the map stays. */
exports.deliveryDetailsSchema = zod_1.z.object({
    addressLine: validation_1.trimmedString.max(1000),
    phone: validation_1.trimmedString.max(20),
    notes: validation_1.nullableTrimmedString,
});
const starsSchema = zod_1.z.number().int().min(1).max(5);
exports.orderFeedbackSchema = zod_1.z.object({
    customerKey: customerKeySchema,
    driverRating: starsSchema.nullable().optional(),
    avoidDriver: zod_1.z.boolean().optional(),
    shopReview: zod_1.z.object({ rating: starsSchema, comment: zod_1.z.string().max(2000).nullable().optional() }).optional(),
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
    /** The customer chose "send the rest" at checkout: nobody was asked, and the shop needn't confirm again. */
    agreedInAdvance: zod_1.z.boolean().optional(),
    /** What the customer takes instead, by the id of the item it replaces. Left out = none of it. */
    replacementIds: zod_1.z.array(validation_1.trimmedString).max(100).optional(),
    revisedPayment: revisedPaymentSchema.nullable().optional(),
});
// Optional: the branches whose NearCart shops are still unconfirmed today. Absent = org-wide.
exports.shopOpenReminderBodySchema = zod_1.z
    .object({
    branchIds: zod_1.z.array(validation_1.trimmedString).max(200).optional(),
})
    .optional()
    .default({});
exports.adminAlertBodySchema = zod_1.z.object({
    type: validation_1.trimmedString,
    title: validation_1.trimmedString,
    body: zod_1.z.string().trim().max(1000),
    data: zod_1.z.record(zod_1.z.string()).default({}),
});
/** NearCart's admin decided on a shop's listing. Only ids and the answer: the wording is ours. */
exports.listingDecisionBodySchema = zod_1.z.object({
    branchId: validation_1.trimmedString,
    // DETAILS_*: about a new name or address of a shop that is already listed.
    decision: zod_1.z.enum(["APPROVED", "REJECTED", "DETAILS_APPROVED", "DETAILS_REJECTED"]),
});
// Optional body of the bridge cancel. No body / no reason = a customer cancel, allowed only while
// the order is pending (what an older NearCart, which sends nothing, gets). SYNC_RETRY = NearCart's
// retry sweep re-sending a customer cancel it had already accepted — see cancelBridgedSalesOrder.
exports.cancelBridgedSalesOrderBodySchema = zod_1.z
    .object({
    reason: zod_1.z.enum(["CUSTOMER", "SYNC_RETRY"]).optional(),
    preventCreation: zod_1.z.boolean().optional(),
    onlyIfMissing: zod_1.z.boolean().optional(),
})
    .optional()
    .default({});
