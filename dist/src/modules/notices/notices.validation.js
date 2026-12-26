"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.noticePlacesQuerySchema = exports.createNoticeSchema = void 0;
const zod_1 = require("zod");
const TWO_WEEKS_MINUTES = 14 * 24 * 60;
exports.createNoticeSchema = zod_1.z.object({
    title: zod_1.z.string().trim().min(3, "Write a short title").max(80),
    message: zod_1.z.string().trim().min(3, "Say what is going on").max(300),
    audience: zod_1.z.enum(["ALL", "CUSTOMERS", "SHOPS", "DRIVERS"]).default("ALL"),
    pausesOrders: zod_1.z.boolean().default(false),
    minutes: zod_1.z.number().int().min(15).max(TWO_WEEKS_MINUTES),
    /** Left out = everywhere. */
    area: zod_1.z.object({ branchId: zod_1.z.string().trim().min(1), radiusKm: zod_1.z.number().min(0.5).max(50) }).optional(),
});
exports.noticePlacesQuerySchema = zod_1.z.object({ search: zod_1.z.string().trim().max(80).default("") });
