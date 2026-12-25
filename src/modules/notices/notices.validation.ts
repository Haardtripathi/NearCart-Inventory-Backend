import { z } from "zod";

const TWO_WEEKS_MINUTES = 14 * 24 * 60;

export const createNoticeSchema = z.object({
  title: z.string().trim().min(3, "Write a short title").max(80),
  message: z.string().trim().min(3, "Say what is going on").max(300),
  audience: z.enum(["ALL", "CUSTOMERS", "SHOPS", "DRIVERS"]).default("ALL"),
  pausesOrders: z.boolean().default(false),
  minutes: z.number().int().min(15).max(TWO_WEEKS_MINUTES),
  /** Left out = everywhere. */
  area: z.object({ branchId: z.string().trim().min(1), radiusKm: z.number().min(0.5).max(50) }).optional(),
});

export const noticePlacesQuerySchema = z.object({ search: z.string().trim().max(80).default("") });

export type CreateNoticeInput = z.infer<typeof createNoticeSchema>;
