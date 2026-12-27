import { z } from "zod";

import {
  decimalInputSchema,
  nullableTrimmedString,
  optionalTrimmedString,
  paginationQuerySchema,
  strictBooleanQueryParam,
  trimmedString,
} from "../../utils/validation";

export const marketplaceOrganizationsQuerySchema = z.object({
  search: optionalTrimmedString,
  lang: optionalTrimmedString,
});

export const marketplaceCatalogQuerySchema = paginationQuerySchema.extend({
  branchId: trimmedString,
  category: optionalTrimmedString,
  brand: optionalTrimmedString,
  // strictBooleanQueryParam (not z.coerce.boolean()): the latter treats the query string
  // "false" as truthy (Boolean("false") === true), which would silently invert an explicit
  // `inStockOnly=false` from a caller instead of respecting it.
  inStockOnly: strictBooleanQueryParam,
  vegOnly: strictBooleanQueryParam,
  sort: z.enum(["featured", "name-asc", "price-asc", "price-desc", "newest"]).default("featured"),
  lang: optionalTrimmedString,
});

export const marketplaceSearchSchema = z.object({
  shops: z.array(z.object({ organizationId: trimmedString, branchId: trimmedString })).min(1).max(50),
  search: z.string().trim().min(1).max(200),
  limitPerShop: z.number().int().min(1).max(50).default(8),
  inStockOnly: z.boolean().default(true),
  vegOnly: z.boolean().default(false),
});

export const marketplaceScopedQuerySchema = z.object({
  branchId: trimmedString,
  lang: optionalTrimmedString,
});

// `items` may be empty: a cart of photo items only still needs the shop/branch facts for its quote.
export const marketplaceAvailabilitySchema = z.object({
  branchId: trimmedString,
  items: z
    .array(
      z.object({
        productId: trimmedString,
        // Nullable: NearCart sends `variantId: item.variantId || null` for cart items that
        // weren't validated against a specific variant (public-storefront.service.ts) — the same
        // pattern as `inventoryVariantId` in the bridged sales-order schema below.
        // optionalTrimmedString would reject a literal `null` (only string | undefined pass
        // z.string().optional()), rejecting this exact real request shape with a 400.
        variantId: nullableTrimmedString,
        quantity: z.coerce.number().positive(),
      }),
    ),
  lang: optionalTrimmedString,
});

const customerKeySchema = z.string().regex(/^[a-f0-9]{64}$/);

const bridgedSalesOrderCustomerSchema = z.object({
  name: trimmedString,
  phone: trimmedString,
  addressLine: optionalTrimmedString,
  // .nullable() matters here: NearCart sends `latitude: order.latitude` verbatim, which is a
  // nullable column (unknown location) — without .nullable(), z.coerce.number() would coerce a
  // literal `null` to 0 (Number(null) === 0) instead of rejecting/preserving it as unknown.
  latitude: z.coerce.number().min(-90).max(90).nullable().optional(),
  longitude: z.coerce.number().min(-180).max(180).nullable().optional(),
  /** Which NearCart account this is, as a hash. Same person, whatever name or phone they type. */
  key: customerKeySchema.optional(),
});

const bridgedSalesOrderItemSchema = z.object({
  inventoryProductId: trimmedString,
  // Nullable: NearCart sends `inventoryVariantId: item.inventoryVariantId ?? null` for cart items
  // that were validated without pinning a specific variant (see NearCart's
  // public-storefront.service.ts: `variantId: item.variantId || null`). When absent, the service
  // resolves the product's default/first variant instead of requiring an exact id match.
  inventoryVariantId: nullableTrimmedString,
  quantity: decimalInputSchema,
  unitPrice: decimalInputSchema,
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
const moneyAmountSchema = z.number().finite().nonnegative();

const bridgedSalesOrderPaymentSchema = z.object({
  method: z.enum(["COD", "ONLINE", "PAY_ON_PICKUP"]).optional(),
  status: z.enum(["PENDING", "PAID", "FAILED", "REFUNDED"]).optional(),
  itemTotal: moneyAmountSchema.optional(),
  deliveryFee: moneyAmountSchema.optional(),
  weatherSurchargeFee: moneyAmountSchema.optional(),
  discountTotal: moneyAmountSchema.optional(),
  loyaltyDiscount: moneyAmountSchema.optional(),
  couponCode: z.string().trim().min(1).max(64).optional(),
  amountPayable: moneyAmountSchema.optional(),
  currency: z.string().trim().min(1).max(8).optional(),
});

const bridgedPhotoItemSchema = z.object({
  lineId: trimmedString,
  note: z.string().trim().max(500).nullable().optional(),
  quantity: z.number().int().min(1).max(99),
  photos: z.array(z.string().url().max(500)).min(1).max(3),
});

export const photoItemsResponseSchema = z.object({
  acceptedLineIds: z.array(trimmedString).max(20),
});

export const addItemsSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start") }),
  z.object({ action: z.literal("cancel") }),
  z.object({
    action: z.literal("add"),
    requestId: z.string().regex(/^[A-Za-z0-9_-]{8,80}$/),
    lines: z
      .array(
        z.object({
          itemId: trimmedString,
          inventoryProductId: trimmedString,
          inventoryVariantId: trimmedString.nullable(),
          quantity: z.number().int().positive().max(999),
          unitPrice: z.number().positive(),
          display: z.record(z.string(), z.unknown()).optional(),
        }),
      )
      .min(1)
      .max(100),
  }),
]);

export const createBridgedSalesOrderSchema = z.object({
  branchId: trimmedString,
  externalOrderId: trimmedString,
  externalOrderNumber: optionalTrimmedString,
  handoffExpiresAt: z.string().datetime().optional(),
  customer: bridgedSalesOrderCustomerSchema,
  // May be empty when the order is made of photo items only (checked by the refine below).
  items: z.array(bridgedSalesOrderItemSchema),
  photoItems: z.array(bridgedPhotoItemSchema).max(10).optional(),
  // Nullable: NearCart's Order.notes column is `String?` — a caller forwarding it verbatim would
  // send a literal `null` when no notes were given, which optionalTrimmedString would reject.
  notes: nullableTrimmedString,
  payment: bridgedSalesOrderPaymentSchema.nullable().optional(),
  wishes: z
    .object({ ifMissing: z.enum(["ASK", "SEND_REST"]).optional(), paysWith: z.number().int().min(10).max(2000).nullable().optional() })
    .nullable()
    .optional(),
  // Delivery batching (2026-09-26). All optional so older NearCart builds keep working:
  // checkoutGroupId = one checkout's per-shop orders; combinedDelivery = NearCart priced this
  // order as part of one shared trip with its group siblings; deliverySpeed SAVER = the customer
  // opted in to sharing the driver with other customers for a cheaper fee.
  delivery: z
    .object({
      checkoutGroupId: z.string().trim().min(1).max(64).nullable().optional(),
      dispatchRecipientKey: z.string().regex(/^[a-f0-9]{64}$/).optional(),
      combinedDelivery: z.boolean().optional(),
      deliverySpeed: z.enum(["STANDARD", "SAVER"]).optional(),
      // "Order for later": the hour the customer chose, and when the shop next looks at orders.
      deliverFrom: z.string().datetime().optional(),
      deliverUntil: z.string().datetime().optional(),
      shopAnswersAt: z.string().datetime().optional(),
    })
    .refine((value) => Boolean(value.deliverFrom) === Boolean(value.deliverUntil), { message: "A delivery hour needs a start and an end" })
    .nullable()
    .optional(),
}).refine((value) => value.items.length > 0 || (value.photoItems?.length ?? 0) > 0, {
  message: "An order needs at least one item",
  path: ["items"],
});

/** The customer corrects flat, landmark, phone or note while the order runs. The place on the map stays. */
export const deliveryDetailsSchema = z.object({
  addressLine: trimmedString.max(1000),
  phone: trimmedString.max(20),
  notes: nullableTrimmedString,
});

const starsSchema = z.number().int().min(1).max(5);

export const orderFeedbackSchema = z.object({
  customerKey: customerKeySchema,
  driverRating: starsSchema.nullable().optional(),
  avoidDriver: z.boolean().optional(),
  shopReview: z.object({ rating: starsSchema, comment: z.string().max(2000).nullable().optional() }).optional(),
});

export const externalOrderIdParamSchema = z.object({
  externalOrderId: trimmedString,
});

export const organizationExternalOrderIdParamSchema = z.object({
  organizationId: trimmedString,
  externalOrderId: trimmedString,
});

export const organizationBranchParamSchema = z.object({
  organizationId: trimmedString,
  branchId: trimmedString,
});

export const organizationParamSchema = z.object({
  organizationId: trimmedString,
});

/**
 * The customer's answer to a shop's partial-fulfilment proposal. `accepted` is the whole
 * contract; `revisedPayment` is an optional correction from NearCart for the cases where its own
 * coupon/loyalty rules change the bill beyond the pure item-total reduction this backend can
 * compute on its own (most importantly: a coupon whose minimum spend no longer holds has to be
 * dropped, which pushes the amount payable back UP). Without it we fall back to the proposal's
 * own `proposedAmountPayable`, so an older NearCart keeps working.
 */
const revisedPaymentSchema = z.object({
  discountTotal: moneyAmountSchema.optional(),
  loyaltyDiscount: moneyAmountSchema.optional(),
  couponCode: z.string().trim().min(1).max(64).nullable().optional(),
  amountPayable: moneyAmountSchema.optional(),
});

export const partialFulfilmentResponseSchema = z.object({
  accepted: z.boolean(),
  /** The customer chose "send the rest" at checkout: nobody was asked, and the shop needn't confirm again. */
  agreedInAdvance: z.boolean().optional(),
  /** What the customer takes instead, by the id of the item it replaces. Left out = none of it. */
  replacementIds: z.array(trimmedString).max(100).optional(),
  revisedPayment: revisedPaymentSchema.nullable().optional(),
});

// Optional: the branches whose NearCart shops are still unconfirmed today. Absent = org-wide.
export const shopOpenReminderBodySchema = z
  .object({
    branchIds: z.array(trimmedString).max(200).optional(),
  })
  .optional()
  .default({});

export const adminAlertBodySchema = z.object({
  type: trimmedString,
  title: trimmedString,
  body: z.string().trim().max(1000),
  data: z.record(z.string()).default({}),
});

/** NearCart's admin decided on a shop's listing. Only ids and the answer: the wording is ours. */
export const listingDecisionBodySchema = z.object({
  branchId: trimmedString,
  // DETAILS_*: about a new name or address of a shop that is already listed.
  decision: z.enum(["APPROVED", "REJECTED", "DETAILS_APPROVED", "DETAILS_REJECTED"]),
});

// Optional body of the bridge cancel. No body / no reason = a customer cancel, allowed only while
// the order is pending (what an older NearCart, which sends nothing, gets). SYNC_RETRY = NearCart's
// retry sweep re-sending a customer cancel it had already accepted — see cancelBridgedSalesOrder.
export const cancelBridgedSalesOrderBodySchema = z
  .object({
    reason: z.enum(["CUSTOMER", "SYNC_RETRY"]).optional(),
    preventCreation: z.boolean().optional(),
    onlyIfMissing: z.boolean().optional(),
  })
  .optional()
  .default({});
