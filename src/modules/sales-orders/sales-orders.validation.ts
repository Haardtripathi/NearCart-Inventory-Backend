import { OrderSource, PaymentStatus, SalesOrderStatus, DriverDispatchMode } from "@prisma/client";
import { z } from "zod";

import {
  decimalInputSchema,
  optionalTrimmedString,
  paginationQuerySchema,
  trimmedString,
} from "../../utils/validation";

const salesOrderItemSchema = z.object({
  productId: trimmedString,
  variantId: trimmedString,
  quantity: decimalInputSchema,
  unitPrice: decimalInputSchema.optional(),
  taxRate: decimalInputSchema.optional(),
  discountAmount: decimalInputSchema.optional(),
  metadata: z.unknown().optional(),
});

export const salesOrderQuerySchema = paginationQuerySchema.extend({
  branchId: optionalTrimmedString,
  customerId: optionalTrimmedString,
  status: z.nativeEnum(SalesOrderStatus).optional(),
  paymentStatus: z.nativeEnum(PaymentStatus).optional(),
  source: z.nativeEnum(OrderSource).optional(),
});

export const createSalesOrderSchema = z.object({
  branchId: trimmedString,
  customerId: optionalTrimmedString,
  orderNumber: optionalTrimmedString,
  source: z.nativeEnum(OrderSource).optional(),
  status: z.enum([SalesOrderStatus.DRAFT, SalesOrderStatus.PENDING]).optional(),
  paymentStatus: z.nativeEnum(PaymentStatus).optional(),
  notes: optionalTrimmedString,
  items: z.array(salesOrderItemSchema).min(1),
  handedOver: z.boolean().optional(),
});

export const updateSalesOrderSchema = z.object({
  branchId: optionalTrimmedString,
  customerId: optionalTrimmedString,
  source: z.nativeEnum(OrderSource).optional(),
  status: z.enum([
    SalesOrderStatus.DRAFT,
    SalesOrderStatus.PENDING,
    SalesOrderStatus.READY,
    SalesOrderStatus.OUT_FOR_DELIVERY,
  ]).optional(),
  paymentStatus: z.nativeEnum(PaymentStatus).optional(),
  notes: optionalTrimmedString,
  items: z.array(salesOrderItemSchema).min(1).optional(),
});

export const rejectSalesOrderSchema = z.object({
  rejectionReason: trimmedString,
});

export const blockCustomerSchema = z.object({
  reason: z.string().trim().max(300).nullable().optional(),
});

export const assignDriverSchema = z.object({
  driverId: trimmedString,
});

// Shop-owned drivers (2026-09-24). Both optional on mark-ready: no body = "Let NearCart choose",
// exactly the old behaviour, so the web dashboard and older app builds are unaffected. Whether an
// own driver has to be named depends on the order: not when it's packed long before its hour.
const ownDriverRequired = (value: { dispatchMode?: DriverDispatchMode; driverId?: string }) =>
  value.dispatchMode !== DriverDispatchMode.OWN_DRIVER || Boolean(value.driverId);

export const markReadySchema = z
  .object({
    dispatchMode: z.nativeEnum(DriverDispatchMode).optional(),
    driverId: trimmedString.optional(),
  });

export const dispatchSalesOrderSchema = z
  .object({
    dispatchMode: z.nativeEnum(DriverDispatchMode),
    driverId: trimmedString.optional(),
  });

export const replaceSalesOrderDriverSchema = z
  .object({
    expectedDriverId: trimmedString,
    expectedAssignedAt: z.string().datetime(),
    reason: z.string().trim().min(1).max(240).optional(),
    dispatchMode: z.nativeEnum(DriverDispatchMode).optional(),
    driverId: trimmedString.optional(),
  })
  .refine(ownDriverRequired, { message: "Pick one of your drivers", path: ["driverId"] });

/**
 * Shop-side partial fulfilment: "of what this customer ordered, here is what I can actually
 * supply". `availableQuantity: 0` means "cannot supply this item at all" — which is exactly why
 * this is `nonnegative()` rather than `positive()`. The per-item upper bound (never more than was
 * ordered) and the "at least one item must survive" rule both need the order itself, so they live
 * in the service (see buildPartialFulfilmentProposal), not here.
 */
export const proposePartialFulfilmentSchema = z.object({
  items: z
    .array(
      z.object({
        salesOrderItemId: trimmedString,
        availableQuantity: z.coerce.number().nonnegative(),
        /** "Take this instead": another item of the shop, for what is missing. */
        replacement: z.object({ variantId: trimmedString, quantity: z.number().int().positive().max(99) }).nullish(),
      }),
    )
    .min(1),
  note: optionalTrimmedString,
});

/** "Something is missing" after accepting: what is there after all. */
export const moreTimeSchema = z.object({ minutes: z.number().int().min(5).max(45) });

export const takeOffItemsSchema = z.object({
  items: z.array(z.object({ salesOrderItemId: trimmedString, availableQuantity: z.coerce.number().nonnegative() })).min(1).max(200),
  soldOut: z.boolean().optional(),
});

export const replacementSearchSchema = z.object({ search: z.string().trim().max(80).optional() });

export const pricePhotoItemsSchema = z.object({
  lines: z
    .array(
      z.object({
        lineId: trimmedString,
        // Whole rupees; null = not available.
        unitPrice: z.number().int().positive().max(100_000).nullable(),
      }),
    )
    .min(1)
    .max(10),
});
