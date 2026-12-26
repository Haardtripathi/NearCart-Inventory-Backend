"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.customerHistory = customerHistory;
exports.isCustomerBlocked = isCustomerBlocked;
exports.blockCustomerOfOrder = blockCustomerOfOrder;
exports.listBlockedCustomers = listBlockedCustomers;
exports.unblockCustomer = unblockCustomer;
const client_1 = require("@prisma/client");
const prisma_1 = require("../../config/prisma");
const ApiError_1 = require("../../utils/ApiError");
const audit_service_1 = require("../audit/audit.service");
const could_not_deliver_reasons_1 = require("../driver-orders/could-not-deliver-reasons");
/**
 * What a shop may know about the person behind an app order: how often they ordered HERE and
 * whether they took their orders. And the shop's own list of people it takes no orders from.
 * Cash on delivery makes both matter: an order nobody takes costs the shop and the driver.
 */
const NOT_TAKEN = [could_not_deliver_reasons_1.COULD_NOT_DELIVER_REASONS.CUSTOMER_UNREACHABLE, could_not_deliver_reasons_1.COULD_NOT_DELIVER_REASONS.CUSTOMER_REFUSED];
/** The account when the order names it, else the same name and phone. */
const sameCustomer = (order) => ({
    organizationId: order.organizationId,
    id: { not: order.id },
    OR: [...(order.customerKey ? [{ customerKey: order.customerKey }] : []), { customerId: order.customerId }],
});
/** Null for counter sales. */
async function customerHistory(order) {
    if (!order.externalOrderId || !order.customerId)
        return null;
    const [delivered, notTaken, block] = await Promise.all([
        prisma_1.prisma.salesOrder.count({ where: { ...sameCustomer(order), status: client_1.SalesOrderStatus.DELIVERED } }),
        prisma_1.prisma.salesOrder.count({ where: { ...sameCustomer(order), status: client_1.SalesOrderStatus.RETURNED, rejectionReason: { in: NOT_TAKEN } } }),
        findBlock(order.organizationId, { key: order.customerKey, phone: order.customer?.phone ?? null }),
    ]);
    return { delivered, notTaken, blockedId: block?.id ?? null };
}
function findBlock(organizationId, customer) {
    const or = [...(customer.key ? [{ customerKey: customer.key }] : []), ...(customer.phone ? [{ phone: customer.phone }] : [])];
    return or.length === 0 ? null : prisma_1.prisma.blockedCustomer.findFirst({ where: { organizationId, OR: or } });
}
async function isCustomerBlocked(organizationId, customer) {
    return (await findBlock(organizationId, customer)) !== null;
}
/** The orders that are running stay: only new ones are refused. */
async function blockCustomerOfOrder(order, actorUserId, reason) {
    if (!order.externalOrderId || !order.customer?.phone) {
        throw ApiError_1.ApiError.badRequest("Only a customer who ordered in the NearCart app can be blocked");
    }
    const details = { customerKey: order.customerKey, name: order.customer.name, reason, createdById: actorUserId };
    const blocked = await prisma_1.prisma.blockedCustomer.upsert({
        where: { organizationId_phone: { organizationId: order.organizationId, phone: order.customer.phone } },
        create: { organizationId: order.organizationId, phone: order.customer.phone, ...details },
        update: details,
    });
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        organizationId: order.organizationId, actorUserId, action: client_1.AuditAction.UPDATE, entityType: "BlockedCustomer", entityId: blocked.id,
        meta: { event: "CUSTOMER_BLOCKED", salesOrderId: order.id, reason },
    });
    return blocked;
}
function listBlockedCustomers(organizationId) {
    return prisma_1.prisma.blockedCustomer.findMany({
        where: { organizationId },
        orderBy: { createdAt: "desc" },
        take: 500,
        select: { id: true, name: true, phone: true, reason: true, createdAt: true },
    });
}
async function unblockCustomer(organizationId, id, actorUserId) {
    const { count } = await prisma_1.prisma.blockedCustomer.deleteMany({ where: { id, organizationId } });
    if (count === 0)
        return; // tapped twice
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        organizationId, actorUserId, action: client_1.AuditAction.UPDATE, entityType: "BlockedCustomer", entityId: id, meta: { event: "CUSTOMER_UNBLOCKED" },
    });
}
