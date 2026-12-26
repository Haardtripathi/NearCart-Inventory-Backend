"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.updateSupplierSchema = exports.createSupplierSchema = exports.supplierQuerySchema = void 0;
const zod_1 = require("zod");
const validation_1 = require("../../utils/validation");
const supplierTranslationSchema = zod_1.z.object({
    language: validation_1.languageCodeSchema,
    name: validation_1.trimmedString,
});
exports.supplierQuerySchema = validation_1.paginationQuerySchema.extend({
    // strictBooleanQueryParam (not z.coerce.boolean()): the latter treats the query string
    // "false" as truthy, silently inverting an explicit ?isActive=false filter.
    isActive: validation_1.strictBooleanQueryParam,
});
exports.createSupplierSchema = zod_1.z.object({
    name: validation_1.trimmedString,
    code: validation_1.optionalTrimmedString,
    phone: validation_1.optionalTrimmedString,
    email: validation_1.optionalEmailSchema,
    taxNumber: validation_1.optionalTrimmedString,
    address: zod_1.z.unknown().optional(),
    notes: validation_1.optionalTrimmedString,
    isActive: zod_1.z.boolean().optional(),
    translations: (0, validation_1.uniqueLanguageArraySchema)(supplierTranslationSchema).optional(),
});
exports.updateSupplierSchema = exports.createSupplierSchema.partial().extend({
    code: (0, validation_1.clearable)(validation_1.optionalTrimmedString),
    phone: (0, validation_1.clearable)(validation_1.optionalTrimmedString),
    email: (0, validation_1.clearable)(validation_1.optionalEmailSchema),
    taxNumber: (0, validation_1.clearable)(validation_1.optionalTrimmedString),
    notes: (0, validation_1.clearable)(validation_1.optionalTrimmedString),
});
