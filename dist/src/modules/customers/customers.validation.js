"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.updateCustomerSchema = exports.createCustomerSchema = exports.customerQuerySchema = void 0;
const zod_1 = require("zod");
const validation_1 = require("../../utils/validation");
exports.customerQuerySchema = validation_1.paginationQuerySchema.extend({
    // strictBooleanQueryParam (not z.coerce.boolean()): the latter treats the query string
    // "false" as truthy, silently inverting an explicit ?isActive=false filter.
    isActive: validation_1.strictBooleanQueryParam,
});
exports.createCustomerSchema = zod_1.z.object({
    name: validation_1.trimmedString,
    phone: validation_1.optionalTrimmedString,
    email: validation_1.optionalEmailSchema,
    address: zod_1.z.unknown().optional(),
    notes: validation_1.optionalTrimmedString,
    isActive: zod_1.z.boolean().optional(),
});
exports.updateCustomerSchema = exports.createCustomerSchema.partial().extend({
    phone: (0, validation_1.clearable)(validation_1.optionalTrimmedString),
    email: (0, validation_1.clearable)(validation_1.optionalEmailSchema),
    notes: (0, validation_1.clearable)(validation_1.optionalTrimmedString),
});
