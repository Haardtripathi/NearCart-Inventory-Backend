import { BranchType } from "@prisma/client";
import { z } from "zod";

import {
  clearable,
  fssaiSchema,
  gstinSchema,
  optionalEmailSchema,
  optionalLatitudeSchema,
  optionalLongitudeSchema,
  paginationQuerySchema,
  optionalShopPhoneSchema,
  optionalTrimmedString,
  strictBooleanQueryParam,
  trimmedString,
  upiIdSchema,
} from "../../utils/validation";

export const branchQuerySchema = paginationQuerySchema.extend({
  // strictBooleanQueryParam (not z.coerce.boolean()): the latter treats the query string
  // "false" as truthy, silently inverting an explicit ?isActive=false filter.
  isActive: strictBooleanQueryParam,
});

export const createBranchSchema = z.object({
  code: optionalTrimmedString, // Auto-generated if not provided
  name: trimmedString,
  type: z.nativeEnum(BranchType),
  phone: optionalShopPhoneSchema,
  email: optionalEmailSchema,
  addressLine1: optionalTrimmedString,
  addressLine2: optionalTrimmedString,
  city: optionalTrimmedString,
  state: optionalTrimmedString,
  country: optionalTrimmedString,
  postalCode: optionalTrimmedString,
  // Pickup-point coordinates for nearest-free-driver auto-assignment (see
  // `findNearestFreeDriver` in sales-orders.service.ts) — optional since not every shop owner has
  // coordinates handy at creation time; can be backfilled later via PATCH.
  latitude: optionalLatitudeSchema,
  longitude: optionalLongitudeSchema,
  isActive: z.boolean().optional(),
  // Off = this branch's own drivers don't pay for the goods at pickup (modules/goods-payments).
  ownDriverPaysAtPickup: z.boolean().optional(),
  // Where drivers send the money for the goods when they pay by UPI.
  upiId: upiIdSchema.optional(),
  fssaiNumber: fssaiSchema.optional(),
  gstin: gstinSchema.optional(),
});

// The rest of the address and the phone stay as they are when left empty: NearCart needs them.
export const updateBranchSchema = createBranchSchema.partial().extend({
  email: clearable(optionalEmailSchema),
  addressLine2: clearable(optionalTrimmedString),
});
