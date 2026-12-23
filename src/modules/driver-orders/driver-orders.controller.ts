import type { Request, Response } from "express";

import { countUnreadChats } from "../order-chat/order-chat.service";
import { sendSuccess } from "../../utils/ApiResponse";
import { ApiError } from "../../utils/ApiError";
import { NOT_ENOUGH_CASH } from "../goods-payments/goods-payments.rules";
import { pickupPackageProofSchema } from "./driver-orders.validation";
import {
  acceptDriverOrder,
  arriveDriverOrder,
  couldNotDeliverDriverOrder,
  declineDriverOrder,
  deliverDriverOrder,
  getDriverEarningsSummary,
  getDriverPerformanceSummary,
  listDriverOrderHistory,
  listDriverOrders,
  getCurrentDriverTrip,
  getDriverAvailability,
  pickupDriverOrder,
  registerDriverDeviceTokenForDriver,
  updateDriverAvailability,
  updateDriverLocation,
  type DriverEarningsRange,
} from "./driver-orders.service";

const uploadedPhotos = (req: Request) => (Array.isArray(req.files) ? req.files : []);

const EARNINGS_RANGES: DriverEarningsRange[] = ["today", "week", "month", "all"];

function parseEarningsRange(value: unknown): DriverEarningsRange {
  return typeof value === "string" && (EARNINGS_RANGES as string[]).includes(value)
    ? (value as DriverEarningsRange)
    : "today";
}

export async function listDriverOrdersController(req: Request, res: Response) {
  const { driverId } = req.driverAuth!;
  const orders = await listDriverOrders(driverId);
  const unread = await countUnreadChats("DRIVER", orders, driverId);
  const data = orders.map((order) => ({ ...order, unreadMessages: unread.get(order.id) ?? 0 }));
  return sendSuccess(res, 200, "Assigned orders fetched successfully", data);
}

export async function getCurrentDriverTripController(req: Request, res: Response) {
  const data = await getCurrentDriverTrip(req.driverAuth!.driverId);
  return sendSuccess(res, 200, "Current trip fetched successfully", data);
}

export async function pickupDriverOrderController(req: Request, res: Response) {
  let proof: unknown = req.body?.packageProof;
  if (typeof proof === "string") {
    try {
      proof = JSON.parse(proof);
    } catch {
      throw ApiError.badRequest("Invalid package proof");
    }
    if (proof === null) throw ApiError.badRequest("Invalid package proof");
  }
  const parsed = pickupPackageProofSchema.optional().safeParse(proof);
  if (!parsed.success) throw ApiError.badRequest("Invalid package proof");
  const data = await pickupDriverOrder(req.driverAuth!.driverId, req.params.id!, uploadedPhotos(req), parsed.data);
  return sendSuccess(res, 200, "Order picked up successfully", data);
}

export async function arriveDriverOrderController(req: Request, res: Response) {
  const data = await arriveDriverOrder(req.driverAuth!.driverId, req.params.id!);
  return sendSuccess(res, 200, "Arrival recorded successfully", data);
}

export async function declineDriverOrderController(req: Request, res: Response) {
  // `{ reason: "TIMEOUT" }` = the app's offer countdown ran out (counts as a missed offer);
  // anything else is a decision the driver made. NOT_ENOUGH_CASH = can't pay the shop for the goods.
  const given = req.body?.reason;
  const reason = given === "TIMEOUT" || given === NOT_ENOUGH_CASH ? given : undefined;
  const data = await declineDriverOrder(req.driverAuth!.driverId, req.params.id!, { reason });
  return sendSuccess(res, 200, "Order declined successfully", data);
}

export async function couldNotDeliverDriverOrderController(req: Request, res: Response) {
  const data = await couldNotDeliverDriverOrder(req.driverAuth!.driverId, req.params.id!, req.body.reason);
  return sendSuccess(res, 200, "Order marked as not delivered", data);
}

export async function deliverDriverOrderController(req: Request, res: Response) {
  const data = await deliverDriverOrder(req.driverAuth!.driverId, req.params.id!, uploadedPhotos(req));
  return sendSuccess(res, 200, "Order delivered successfully", data);
}

export async function listDriverOrderHistoryController(req: Request, res: Response) {
  const page = Number.parseInt(String(req.query.page ?? "1"), 10) || 1;
  const data = await listDriverOrderHistory(req.driverAuth!.driverId, page);
  return sendSuccess(res, 200, "Delivery history fetched successfully", data);
}

export async function getDriverEarningsSummaryController(req: Request, res: Response) {
  const range = parseEarningsRange(req.query.range);
  const data = await getDriverEarningsSummary(req.driverAuth!.driverId, range);
  return sendSuccess(res, 200, "Earnings summary fetched successfully", data);
}

export async function getDriverPerformanceSummaryController(req: Request, res: Response) {
  const range = parseEarningsRange(req.query.range);
  const data = await getDriverPerformanceSummary(req.driverAuth!.driverId, range);
  return sendSuccess(res, 200, "Performance summary fetched successfully", data);
}

export async function getDriverAvailabilityController(req: Request, res: Response) {
  const data = await getDriverAvailability(req.driverAuth!.driverId);
  return sendSuccess(res, 200, "Availability fetched successfully", data);
}

export async function updateDriverAvailabilityController(req: Request, res: Response) {
  const data = await updateDriverAvailability(req.driverAuth!.driverId, req.body.isAvailableForAssignment);
  return sendSuccess(res, 200, "Availability updated successfully", data);
}

export async function updateDriverLocationController(req: Request, res: Response) {
  const data = await updateDriverLocation(req.driverAuth!.driverId, req.body.latitude, req.body.longitude);
  return sendSuccess(res, 200, "Location updated successfully", data);
}

export async function registerDriverDeviceTokenController(req: Request, res: Response) {
  const data = await registerDriverDeviceTokenForDriver(req.driverAuth!.driverId, req.body);
  return sendSuccess(res, 200, "Device token registered successfully", data);
}

export async function acceptDriverOrderController(req: Request, res: Response) {
  const data = await acceptDriverOrder(req.driverAuth!.driverId, req.params.id!);
  return sendSuccess(res, 200, "Order accepted", data);
}
