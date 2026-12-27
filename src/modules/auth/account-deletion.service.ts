import { randomUUID } from "node:crypto";

import { AuditAction, GoodsPaymentStatus, MembershipStatus, OrderCaseStatus, OrganizationStatus, Prisma, SalesOrderStatus, UserRole } from "@prisma/client";
import bcrypt from "bcrypt";

import { env } from "../../config/env";
import { prisma } from "../../config/prisma";
import { askNearCart } from "../../services/nearcart-client";
import { sendPushToTokens } from "../../services/push-notification.service";
import { ApiError } from "../../utils/ApiError";
import { clearDiscardedPhotos, deleteFeedbackOf } from "../app-feedback/app-feedback.service";
import { createAuditLog } from "../audit/audit.service";
import { OPEN_REFUND_STATUSES } from "../goods-payments/goods-payments.rules";
import { deleteCloudinaryImage } from "../uploads/uploads.service";

/**
 * "Delete my account" in the Partner app (Google Play asks for it in the app). A helper only
 * leaves. When the only owner goes, the shop closes for good: customers no longer see it and its
 * staff lose access. Orders and payments stay for the accounts of customers and drivers, without
 * the names and numbers of the people who worked there.
 */

const RUNNING = [SalesOrderStatus.PENDING, SalesOrderStatus.CONFIRMED, SalesOrderStatus.READY, SalesOrderStatus.OUT_FOR_DELIVERY];
const CLOSED_PATH = "/api/internal/shops/closed";
const INTERACTIVE_TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 30_000 } as const;

/** The shops where this person is the only owner left. */
async function shopsThatClose(userId: string) {
  const owned = await prisma.organizationMembership.findMany({
    where: { userId, role: UserRole.ORG_ADMIN, status: MembershipStatus.ACTIVE, organization: { deletedAt: null } },
    select: {
      organization: {
        select: {
          id: true,
          name: true,
          memberships: {
            where: {
              userId: { not: userId },
              role: UserRole.ORG_ADMIN,
              status: MembershipStatus.ACTIVE,
              // The NearCart admin may hold a row in the shop, but does not run it.
              user: { isActive: true, platformRole: null },
            },
            select: { id: true },
            take: 1,
          },
        },
      },
    },
  });
  return owned.map(({ organization }) => organization).filter((organization) => organization.memberships.length === 0);
}

async function assertNothingOpen(shop: { id: string; name: string }) {
  const [orders, payments, reports] = await Promise.all([
    prisma.salesOrder.count({ where: { organizationId: shop.id, status: { in: RUNNING } } }),
    prisma.goodsPayment.count({
      where: {
        organizationId: shop.id,
        OR: [
          { refundStatus: { in: OPEN_REFUND_STATUSES } },
          { refundStatus: null, status: { in: [GoodsPaymentStatus.PAID, GoodsPaymentStatus.NOT_RECEIVED] }, resolution: null },
        ],
      },
    }),
    prisma.orderCase.count({ where: { organizationId: shop.id, status: { not: OrderCaseStatus.CLOSED } } }),
  ]);
  if (orders) {
    throw ApiError.conflict(`${shop.name} still has ${orders === 1 ? "an open order" : `${orders} open orders`}. Finish or cancel ${orders === 1 ? "it" : "them"} first.`, { code: "ORDERS_OPEN" });
  }
  if (payments) throw ApiError.conflict(`${shop.name} still has an open payment with a driver. Close it first, under Money with drivers.`, { code: "SHOP_PAYMENT_OPEN" });
  if (reports) throw ApiError.conflict(`A customer's report about ${shop.name} is still open. Answer it first, under Complaints.`, { code: "REPORT_OPEN" });
}

/** What the app says before anything happens. */
export async function previewAccountDeletion(userId: string) {
  return { closes: (await shopsThatClose(userId)).map((shop) => shop.name) };
}

/** HIDDEN = no new orders from now on. OPEN takes that back. GONE = the shop's contact details go too. */
async function tellNearCart(organizationId: string, state: "HIDDEN" | "OPEN" | "GONE") {
  if (!env.NEARCART_SERVICE_URL || !env.MARKETPLACE_INTERNAL_TOKEN) return;
  await askNearCart(CLOSED_PATH, { method: "PUT", body: { organizationId, state } });
}

export async function deleteUserAccount(userId: string, password: string) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { passwordHash: true, platformRole: true, email: true } });
  // Not 401: the apps read that as "signed out".
  if (!user.passwordHash || !(await bcrypt.compare(password, user.passwordHash))) throw ApiError.forbidden("That password is not right.");
  if (user.platformRole) throw ApiError.forbidden("NearCart's own accounts can't be deleted here.");

  const shops = await shopsThatClose(userId);
  for (const shop of shops) await assertNothingOpen(shop);

  const shopIds = shops.map((shop) => shop.id);
  const inShops = { organizationId: { in: shopIds } };
  const hidden: string[] = [];
  let photos: string[] = [];
  let driverTokens: string[] = [];
  try {
    // First, so that no customer orders in between.
    for (const id of shopIds) {
      await tellNearCart(id, "HIDDEN");
      hidden.push(id);
    }

    const passwordHash = await bcrypt.hash(randomUUID(), 12);
    await prisma.$transaction(async (tx) => {
      if (shopIds.length > 0) {
        // One may have come in just before the shop was hidden.
        if (await tx.salesOrder.count({ where: { ...inShops, status: { in: RUNNING } } })) {
          throw ApiError.conflict("A new order came in just now. Finish or cancel it first.", { code: "ORDERS_OPEN" });
        }
        const drivers = await tx.driver.findMany({ where: { shopBranch: inShops }, select: { id: true } });
        driverTokens = (
          await tx.deviceToken.findMany({ where: { ownerType: "DRIVER", ownerId: { in: drivers.map((driver) => driver.id) } }, select: { expoPushToken: true } })
        ).map((row) => row.expoPushToken);
        photos = (await tx.branch.findMany({ where: { ...inShops, shopPhotoUrl: { not: null } }, select: { shopPhotoUrl: true } })).map((branch) => branch.shopPhotoUrl!);

        await tx.driver.updateMany({ where: { shopBranch: inShops }, data: { shopBranchId: null, shopJoinedAt: null } });
        await tx.organization.updateMany({ where: { id: { in: shopIds } }, data: { status: OrganizationStatus.INACTIVE, deletedAt: new Date(), phone: null, email: null } });
        await tx.branch.updateMany({ where: inShops, data: { isActive: false, phone: null, email: null, upiId: null, shopPhotoUrl: null } });
        // The shop's address books: people who never had a say in this.
        await tx.customer.updateMany({ where: inShops, data: { name: "Customer", phone: null, email: null, address: Prisma.DbNull, notes: null } });
        await tx.supplier.updateMany({ where: inShops, data: { phone: null, email: null, address: Prisma.DbNull, notes: null } });
        await tx.blockedCustomer.deleteMany({ where: inShops });
        await tx.notificationLog.deleteMany({ where: inShops });
        await tx.organizationMembership.updateMany({ where: inShops, data: { status: MembershipStatus.SUSPENDED } });
      }

      const memberships = await tx.organizationMembership.findMany({ where: { userId }, select: { id: true } });
      await tx.organizationMembership.updateMany({ where: { userId }, data: { status: MembershipStatus.SUSPENDED } });
      await tx.userActionToken.deleteMany({ where: { userId } });
      await tx.deviceToken.deleteMany({ where: { ownerType: "USER", ownerId: userId } });
      await deleteFeedbackOf(tx, "SHOP", userId);
      await tx.user.update({
        where: { id: userId },
        data: { fullName: "Deleted user", email: `deleted-${userId}@deleted.nearcart.local`, passwordHash, isActive: false, emailVerified: false, passwordChangedAt: new Date() },
      });
      // These rows hold a copy of the name and e-mail address.
      await tx.auditLog.updateMany({
        where: { entityId: { in: [userId, ...memberships.map((membership) => membership.id)] }, entityType: { in: ["User", "OrganizationMembership"] } },
        data: { before: Prisma.DbNull, after: Prisma.DbNull, meta: Prisma.DbNull },
      });
      await createAuditLog(tx, { actorUserId: userId, action: AuditAction.DELETE, entityType: "User", entityId: userId, meta: { deletedBy: "SELF", closedOrganizations: shopIds } });
    }, INTERACTIVE_TRANSACTION_OPTIONS);
  } catch (error) {
    for (const id of hidden) {
      await tellNearCart(id, "OPEN").catch((failure) => console.error(`[account-deletion] Shop ${id} stays hidden on NearCart although nothing was deleted`, failure));
    }
    throw error;
  }

  // From here on the account is gone; a server that is away must not say otherwise.
  for (const id of shopIds) {
    await tellNearCart(id, "GONE").catch((error) => console.warn(`[account-deletion] NearCart still has the contact details of closed shop ${id}`, error));
  }
  for (const url of photos) {
    if (!(await deleteCloudinaryImage(url).catch(() => false))) console.warn(`[account-deletion] A photo of a closed shop is still stored: ${url}`);
  }
  void clearDiscardedPhotos();
  if (driverTokens.length > 0) {
    void sendPushToTokens({ tokens: driverTokens, title: "Your shop left NearCart", body: "You now get orders from all shops near you.", data: { type: "SHOP_CLOSED" } });
  }
  return { closed: shops.map((shop) => shop.name) };
}
