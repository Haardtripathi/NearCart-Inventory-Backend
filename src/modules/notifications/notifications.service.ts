import { NotificationLogType, Prisma } from "@prisma/client";

import { prisma } from "../../config/prisma";
import type { DbClient } from "../../types/prisma";
import { ApiError } from "../../utils/ApiError";
import { resolveBranchFilter } from "../../utils/branchAccess";
import { toNullableJsonValue } from "../../utils/json";
import { buildPagination, getPagination } from "../../utils/pagination";

interface RecordNotificationInput {
  organizationId: string;
  type: NotificationLogType;
  title: string;
  body: string;
  data?: unknown;
  /**
   * The branch the alert is about. Stored as `data.branchId` (NotificationLog has no column for
   * it, and adding one needs DDL on the live DB) so the alerts history can be narrowed to the
   * caller's branch access — see listNotificationLogs.
   */
  branchId?: string | null;
}

/**
 * Persists the same shop-staff alert already being pushed via sendPushToOrgStaff — see the
 * NotificationLog model comment in schema.prisma. Called alongside (never instead of) the actual
 * push at both existing org-staff push call sites. Deliberately takes `db: DbClient` (not the
 * bare `prisma` singleton) so it can be called from inside the same transaction the caller is
 * already in (e.g. inventory.service.ts's applyStockMovement) without a second connection — but
 * unlike the push itself, a caller does NOT need to fire-and-forget/try-catch this: a failure
 * here should be rare (a straightforward insert) and, if it does throw, callers should decide for
 * themselves whether that failure should roll back the movement it's describing.
 */
export async function recordNotificationLog(db: DbClient, input: RecordNotificationInput) {
  return db.notificationLog.create({
    data: {
      organizationId: input.organizationId,
      type: input.type,
      title: input.title,
      body: input.body,
      data: toNullableJsonValue(withBranchId(input.data, input.branchId)),
    },
  });
}

function withBranchId(data: unknown, branchId: string | null | undefined) {
  if (!branchId) {
    return data;
  }

  if (data === undefined || data === null) {
    return { branchId };
  }

  return typeof data === "object" && !Array.isArray(data) ? { ...(data as Record<string, unknown>), branchId } : data;
}

/**
 * The branch a NotificationLog row is about, in SQL: `data.branchId` when the writer recorded it,
 * else the branch of the order named by `data.salesOrderId` (rows written before branchId was
 * recorded, and writers that only carry the order id). NULL when neither resolves.
 */
const ROW_BRANCH_SQL = Prisma.sql`COALESCE(json_extract(n."data", '$.branchId'), so."branchId")`;

interface NotificationScope {
  organizationId: string;
  /** undefined = every branch (ALL scope / SUPER_ADMIN); otherwise the only branches visible. */
  branchIds?: string[];
}

function resolveNotificationScope(organizationId: string, membershipBranchAccess: unknown | undefined): NotificationScope {
  const filter = resolveBranchFilter(membershipBranchAccess);
  return { organizationId, branchIds: Array.isArray(filter) ? filter : undefined };
}

/**
 * Ids of the rows a branch-restricted caller may see, newest first. A row is visible when its
 * branch (ROW_BRANCH_SQL) is one of theirs; a row whose branch can't be resolved at all is left
 * out — every alert this backend records today is about a branch, so an unresolvable one is an
 * old row we can't place, and showing another branch's alert is the bug being fixed here.
 */
async function findVisibleNotificationIds(
  scope: Required<NotificationScope>,
  filters: { unreadOnly?: boolean; type?: NotificationLogType; id?: string },
  page?: { skip: number; take: number },
): Promise<{ ids: string[]; total: number }> {
  if (scope.branchIds.length === 0) {
    return { ids: [], total: 0 };
  }

  const where = Prisma.sql`
    FROM "NotificationLog" n
    LEFT JOIN "SalesOrder" so ON so."id" = json_extract(n."data", '$.salesOrderId')
    WHERE n."organizationId" = ${scope.organizationId}
      AND ${ROW_BRANCH_SQL} IN (${Prisma.join(scope.branchIds)})
      ${filters.unreadOnly ? Prisma.sql`AND n."readAt" IS NULL` : Prisma.empty}
      ${filters.type ? Prisma.sql`AND n."type" = ${filters.type}` : Prisma.empty}
      ${filters.id ? Prisma.sql`AND n."id" = ${filters.id}` : Prisma.empty}`;

  const rows = await prisma.$queryRaw<Array<{ id: string }>>(
    page
      ? Prisma.sql`SELECT n."id" AS id ${where} ORDER BY n."createdAt" DESC, n."id" DESC LIMIT ${page.take} OFFSET ${page.skip}`
      : Prisma.sql`SELECT n."id" AS id ${where}`,
  );
  const ids = rows.map((row) => row.id);

  if (!page) {
    return { ids, total: ids.length };
  }

  const countRows = await prisma.$queryRaw<Array<{ total: number | bigint }>>(Prisma.sql`SELECT COUNT(*) AS total ${where}`);
  return { ids, total: Number(countRows[0]?.total ?? 0) };
}

export async function listNotificationLogs(
  organizationId: string,
  query: {
    page: number;
    limit: number;
    unreadOnly?: boolean;
    type?: NotificationLogType;
  },
  membershipBranchAccess?: unknown,
) {
  const { page, limit, skip } = getPagination(query.page, query.limit);
  const scope = resolveNotificationScope(organizationId, membershipBranchAccess);

  if (scope.branchIds) {
    const restricted = { organizationId, branchIds: scope.branchIds };
    const [pageIds, unread] = await Promise.all([
      findVisibleNotificationIds(restricted, query, { skip, take: limit }),
      findVisibleNotificationIds(restricted, { unreadOnly: true }),
    ]);
    const rows = pageIds.ids.length
      ? await prisma.notificationLog.findMany({ where: { id: { in: pageIds.ids } } })
      : [];
    const byId = new Map(rows.map((row) => [row.id, row]));

    return {
      items: pageIds.ids.map((id) => byId.get(id)).filter((row): row is NonNullable<typeof row> => Boolean(row)),
      pagination: buildPagination(page, limit, pageIds.total),
      unreadCount: unread.total,
    };
  }

  const where = {
    organizationId,
    ...(query.unreadOnly ? { readAt: null } : {}),
    ...(query.type ? { type: query.type } : {}),
  };

  const [items, totalItems, unreadCount] = await prisma.$transaction([
    prisma.notificationLog.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip,
      take: limit,
    }),
    prisma.notificationLog.count({ where }),
    prisma.notificationLog.count({ where: { organizationId, readAt: null } }),
  ]);

  return {
    items,
    pagination: buildPagination(page, limit, totalItems),
    unreadCount,
  };
}

export async function markNotificationRead(organizationId: string, id: string, membershipBranchAccess?: unknown) {
  const scope = resolveNotificationScope(organizationId, membershipBranchAccess);
  const existing = await prisma.notificationLog.findFirst({ where: { id, organizationId } });

  // Another branch's alert reads exactly like a missing one — no hint that it exists.
  const visible =
    existing &&
    (!scope.branchIds ||
      (await findVisibleNotificationIds({ organizationId, branchIds: scope.branchIds }, { id })).ids.length > 0);

  if (!existing || !visible) {
    throw ApiError.notFound("Notification not found");
  }

  if (existing.readAt) {
    return existing;
  }

  return prisma.notificationLog.update({
    where: { id },
    data: { readAt: new Date() },
  });
}

export async function markAllNotificationsRead(organizationId: string, membershipBranchAccess?: unknown) {
  const scope = resolveNotificationScope(organizationId, membershipBranchAccess);

  if (scope.branchIds) {
    const { ids } = await findVisibleNotificationIds({ organizationId, branchIds: scope.branchIds }, { unreadOnly: true });
    if (ids.length === 0) {
      return { updatedCount: 0 };
    }
    const result = await prisma.notificationLog.updateMany({
      where: { organizationId, id: { in: ids }, readAt: null },
      data: { readAt: new Date() },
    });
    return { updatedCount: result.count };
  }

  const result = await prisma.notificationLog.updateMany({
    where: { organizationId, readAt: null },
    data: { readAt: new Date() },
  });

  return { updatedCount: result.count };
}
