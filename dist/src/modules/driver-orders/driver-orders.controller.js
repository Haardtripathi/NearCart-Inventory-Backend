"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.listDriverOrdersController = listDriverOrdersController;
exports.getCurrentDriverTripController = getCurrentDriverTripController;
exports.pickupDriverOrderController = pickupDriverOrderController;
exports.arriveDriverOrderController = arriveDriverOrderController;
exports.declineDriverOrderController = declineDriverOrderController;
exports.couldNotDeliverDriverOrderController = couldNotDeliverDriverOrderController;
exports.deliverDriverOrderController = deliverDriverOrderController;
exports.reportAtDoorController = reportAtDoorController;
exports.reportDelayController = reportDelayController;
exports.reportPickupProblemController = reportPickupProblemController;
exports.raiseSosController = raiseSosController;
exports.getDriverUpiController = getDriverUpiController;
exports.updateDriverUpiController = updateDriverUpiController;
exports.listDriverOrderHistoryController = listDriverOrderHistoryController;
exports.getDriverEarningsSummaryController = getDriverEarningsSummaryController;
exports.getDriverPerformanceSummaryController = getDriverPerformanceSummaryController;
exports.getDriverAvailabilityController = getDriverAvailabilityController;
exports.updateDriverAvailabilityController = updateDriverAvailabilityController;
exports.updateDriverLocationController = updateDriverLocationController;
exports.registerDriverDeviceTokenController = registerDriverDeviceTokenController;
exports.acceptDriverOrderController = acceptDriverOrderController;
const order_chat_service_1 = require("../order-chat/order-chat.service");
const ApiResponse_1 = require("../../utils/ApiResponse");
const ApiError_1 = require("../../utils/ApiError");
const goods_payments_rules_1 = require("../goods-payments/goods-payments.rules");
const driver_orders_validation_1 = require("./driver-orders.validation");
const driver_road_service_1 = require("./driver-road.service");
const driver_orders_service_1 = require("./driver-orders.service");
const uploadedPhotos = (req) => (Array.isArray(req.files) ? req.files : []);
const EARNINGS_RANGES = ["today", "week", "month", "all"];
function parseEarningsRange(value) {
    return typeof value === "string" && EARNINGS_RANGES.includes(value)
        ? value
        : "today";
}
async function listDriverOrdersController(req, res) {
    const { driverId } = req.driverAuth;
    const orders = await (0, driver_orders_service_1.listDriverOrders)(driverId);
    const unread = await (0, order_chat_service_1.countUnreadChats)("DRIVER", orders, driverId);
    const data = orders.map((order) => ({ ...order, unreadMessages: unread.get(order.id) ?? 0 }));
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Assigned orders fetched successfully", data);
}
async function getCurrentDriverTripController(req, res) {
    const data = await (0, driver_orders_service_1.getCurrentDriverTrip)(req.driverAuth.driverId);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Current trip fetched successfully", data);
}
async function pickupDriverOrderController(req, res) {
    let proof = req.body?.packageProof;
    if (typeof proof === "string") {
        try {
            proof = JSON.parse(proof);
        }
        catch {
            throw ApiError_1.ApiError.badRequest("Invalid package proof");
        }
        if (proof === null)
            throw ApiError_1.ApiError.badRequest("Invalid package proof");
    }
    const parsed = driver_orders_validation_1.pickupPackageProofSchema.optional().safeParse(proof);
    if (!parsed.success)
        throw ApiError_1.ApiError.badRequest("Invalid package proof");
    const data = await (0, driver_orders_service_1.pickupDriverOrder)(req.driverAuth.driverId, req.params.id, uploadedPhotos(req), parsed.data);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Order picked up successfully", data);
}
async function arriveDriverOrderController(req, res) {
    const data = await (0, driver_orders_service_1.arriveDriverOrder)(req.driverAuth.driverId, req.params.id);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Arrival recorded successfully", data);
}
async function declineDriverOrderController(req, res) {
    // `{ reason: "TIMEOUT" }` = the app's offer countdown ran out (counts as a missed offer);
    // anything else is a decision the driver made. NOT_ENOUGH_CASH = can't pay the shop for the goods.
    const given = req.body?.reason;
    const reason = given === "TIMEOUT" || given === goods_payments_rules_1.NOT_ENOUGH_CASH ? given : driver_orders_service_1.DECLINE_REASONS_FROM_ROAD.find((known) => known === given);
    const data = await (0, driver_orders_service_1.declineDriverOrder)(req.driverAuth.driverId, req.params.id, { reason });
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Order declined successfully", data);
}
async function couldNotDeliverDriverOrderController(req, res) {
    const data = await (0, driver_orders_service_1.couldNotDeliverDriverOrder)(req.driverAuth.driverId, req.params.id, req.body.reason);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Order marked as not delivered", data);
}
async function deliverDriverOrderController(req, res) {
    // Extra facts, never a reason to refuse a delivery.
    const details = driver_orders_validation_1.deliverDetailsSchema.safeParse(req.body ?? {}).data ?? {};
    const { paidBy, latitude, longitude } = details;
    const at = latitude != null && longitude != null ? { latitude, longitude } : undefined;
    const data = await (0, driver_orders_service_1.deliverDriverOrder)(req.driverAuth.driverId, req.params.id, uploadedPhotos(req), { paidBy, at });
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Order delivered successfully", data);
}
async function reportAtDoorController(req, res) {
    return (0, ApiResponse_1.sendSuccess)(res, 200, "The customer knows you're there", await (0, driver_road_service_1.reportAtDoor)(req.driverAuth.driverId, req.params.id));
}
async function reportDelayController(req, res) {
    return (0, ApiResponse_1.sendSuccess)(res, 200, "The customer knows you're late", await (0, driver_road_service_1.reportDelay)(req.driverAuth.driverId, req.body));
}
async function reportPickupProblemController(req, res) {
    return (0, ApiResponse_1.sendSuccess)(res, 200, "The shop was told", await (0, driver_road_service_1.reportPickupProblem)(req.driverAuth.driverId, req.params.id, req.body.reason));
}
async function raiseSosController(req, res) {
    return (0, ApiResponse_1.sendSuccess)(res, 201, "NearCart was told", await (0, driver_road_service_1.raiseSos)(req.driverAuth.driverId, req.body));
}
async function getDriverUpiController(req, res) {
    return (0, ApiResponse_1.sendSuccess)(res, 200, "UPI ID fetched successfully", await (0, driver_road_service_1.getDriverUpi)(req.driverAuth.driverId));
}
async function updateDriverUpiController(req, res) {
    return (0, ApiResponse_1.sendSuccess)(res, 200, "UPI ID saved", await (0, driver_road_service_1.updateDriverUpi)(req.driverAuth.driverId, req.body.upiId));
}
async function listDriverOrderHistoryController(req, res) {
    const page = Number.parseInt(String(req.query.page ?? "1"), 10) || 1;
    const data = await (0, driver_orders_service_1.listDriverOrderHistory)(req.driverAuth.driverId, page);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Delivery history fetched successfully", data);
}
async function getDriverEarningsSummaryController(req, res) {
    const range = parseEarningsRange(req.query.range);
    const data = await (0, driver_orders_service_1.getDriverEarningsSummary)(req.driverAuth.driverId, range);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Earnings summary fetched successfully", data);
}
async function getDriverPerformanceSummaryController(req, res) {
    const range = parseEarningsRange(req.query.range);
    const data = await (0, driver_orders_service_1.getDriverPerformanceSummary)(req.driverAuth.driverId, range);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Performance summary fetched successfully", data);
}
async function getDriverAvailabilityController(req, res) {
    const data = await (0, driver_orders_service_1.getDriverAvailability)(req.driverAuth.driverId);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Availability fetched successfully", data);
}
async function updateDriverAvailabilityController(req, res) {
    const data = await (0, driver_orders_service_1.updateDriverAvailability)(req.driverAuth.driverId, req.body.isAvailableForAssignment);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Availability updated successfully", data);
}
async function updateDriverLocationController(req, res) {
    const data = await (0, driver_orders_service_1.updateDriverLocation)(req.driverAuth.driverId, req.body.latitude, req.body.longitude);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Location updated successfully", data);
}
async function registerDriverDeviceTokenController(req, res) {
    const data = await (0, driver_orders_service_1.registerDriverDeviceTokenForDriver)(req.driverAuth.driverId, req.body);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Device token registered successfully", data);
}
async function acceptDriverOrderController(req, res) {
    const data = await (0, driver_orders_service_1.acceptDriverOrder)(req.driverAuth.driverId, req.params.id);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Order accepted", data);
}
