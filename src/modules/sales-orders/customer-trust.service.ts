import { AuditAction, Prisma, SalesOrderStatus } from "@prisma/client";

import { prisma } from "../../config/prisma";
import { ApiError } from "../../utils/ApiError";
import { createAuditLog } from "../audit/audit.service";
import { COULD_NOT_DELIVER_REASONS } from "../driver-orders/could-not-deliver-reasons";

/**
 * What a shop may know about the person behind an app order: how often they ordered HERE and
 * whether they took their orders. And the shop's own list of people it takes no orders from.
 * Cash on delivery makes both matter: an order nobody takes costs the shop and the driver.
 */

const NOT_TAKEN = [COULD_NOT_DELIVER_REASONS.CUSTOMER_UNREACHABLE, COULD_NOT_DELIVER_REASONS.CUSTOMER_REFUSED];

type OrderOfCustomer = { id: string; organizationId: string; customerId: string | null; customerKey: string | null; externalOrderId: string | null };

/** The account when the order names it, else the same name and phone. */
const sameCustomer = (order: OrderOfCustomer): Prisma.SalesOrderWhereInput => ({
  organizationId: order.organizationId,
  id: { not: order.id },
  OR: [...(order.customerKey ? [{ customerKey: order.customerKey }] : []), { customerId: order.customerId }],
});

/** Null for counter sales. */
export async function customerHistory(order: OrderOfCustomer & { customer: { phone: string | null } | null }) {
  if (!order.externalOrderId || !order.customerId) return null;
  const [delivered, notTaken, block] = await Promise.all([
    prisma.salesOrder.count({ where: { ...sameCustomer(order), status: SalesOrderStatus.DELIVERED } }),
    prisma.salesOrder.count({ where: { ...sameCustomer(order), status: SalesOrderStatus.RETURNED, rejectionReason: { in: NOT_TAKEN } } }),
    findBlock(order.organizationId, { key: order.customerKey, phone: order.customer?.phone ?? null }),
  ]);
  return { delivered, notTaken, blockedId: block?.id ?? null };
}

function findBlock(organizationId: string, customer: { key?: string | null; phone: string | null }) {
  const or = [...(customer.key ? [{ customerKey: customer.key }] : []), ...(customer.phone ? [{ phone: customer.phone }] : [])];
  return or.length === 0 ? null : prisma.blockedCustomer.findFirst({ where: { organizationId, OR: or } });
}

export async function isCustomerBlocked(organizationId: string, customer: { key?: string | null; phone: string | null }): Promise<boolean> {
  return (await findBlock(organizationId, customer)) !== null;
}

/** The orders that are running stay: only new ones are refused. */
export async function blockCustomerOfOrder(
  order: OrderOfCustomer & { customer: { name: string; phone: string | null } | null },
  actorUserId: string,
  reason: string | null,
) {
  if (!order.externalOrderId || !order.customer?.phone) {
    throw ApiError.badRequest("Only a customer who ordered in the NearCart app can be blocked");
  }
  const details = { customerKey: order.customerKey, name: order.customer.name, reason, createdById: actorUserId };
  const blocked = await prisma.blockedCustomer.upsert({
    where: { organizationId_phone: { organizationId: order.organizationId, phone: order.customer.phone } },
    create: { organizationId: order.organizationId, phone: order.customer.phone, ...details },
    update: details,
  });
  await createAuditLog(prisma, {
    organizationId: order.organizationId, actorUserId, action: AuditAction.UPDATE, entityType: "BlockedCustomer", entityId: blocked.id,
    meta: { event: "CUSTOMER_BLOCKED", salesOrderId: order.id, reason },
  });
  return blocked;
}

export function listBlockedCustomers(organizationId: string) {
  return prisma.blockedCustomer.findMany({
    where: { organizationId },
    orderBy: { createdAt: "desc" },
    take: 500,
    select: { id: true, name: true, phone: true, reason: true, createdAt: true },
  });
}

export async function unblockCustomer(organizationId: string, id: string, actorUserId: string) {
  const { count } = await prisma.blockedCustomer.deleteMany({ where: { id, organizationId } });
  if (count === 0) return; // tapped twice
  await createAuditLog(prisma, {
    organizationId, actorUserId, action: AuditAction.UPDATE, entityType: "BlockedCustomer", entityId: id, meta: { event: "CUSTOMER_UNBLOCKED" },
  });
}
