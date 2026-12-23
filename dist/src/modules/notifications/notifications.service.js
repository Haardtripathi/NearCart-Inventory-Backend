"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.recordNotificationLog = recordNotificationLog;
exports.listNotificationLogs = listNotificationLogs;
exports.markNotificationRead = markNotificationRead;
exports.markAllNotificationsRead = markAllNotificationsRead;
const client_1 = require("@prisma/client");
const prisma_1 = require("../../config/prisma");
const ApiError_1 = require("../../utils/ApiError");
const branchAccess_1 = require("../../utils/branchAccess");
const json_1 = require("../../utils/json");
const pagination_1 = require("../../utils/pagination");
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
async function recordNotificationLog(db, input) {
    return db.notificationLog.create({
        data: {
            organizationId: input.organizationId,
            type: input.type,
            title: input.title,
            body: input.body,
            data: (0, json_1.toNullableJsonValue)(withBranchId(input.data, input.branchId)),
        },
    });
}
function withBranchId(data, branchId) {
    if (!branchId) {
        return data;
    }
    if (data === undefined || data === null) {
        return { branchId };
    }
    return typeof data === "object" && !Array.isArray(data) ? { ...data, branchId } : data;
}
/**
 * The branch a NotificationLog row is about, in SQL: `data.branchId` when the writer recorded it,
 * else the branch of the order named by `data.salesOrderId` (rows written before branchId was
 * recorded, and writers that only carry the order id). NULL when neither resolves.
 */
const ROW_BRANCH_SQL = client_1.Prisma.sql `COALESCE(json_extract(n."data", '$.branchId'), so."branchId")`;
function resolveNotificationScope(organizationId, membershipBranchAccess) {
    const filter = (0, branchAccess_1.resolveBranchFilter)(membershipBranchAccess);
    return { organizationId, branchIds: Array.isArray(filter) ? filter : undefined };
}
/**
 * Ids of the rows a branch-restricted caller may see, newest first. A row is visible when its
 * branch (ROW_BRANCH_SQL) is one of theirs; a row whose branch can't be resolved at all is left
 * out — every alert this backend records today is about a branch, so an unresolvable one is an
 * old row we can't place, and showing another branch's alert is the bug being fixed here.
 */
async function findVisibleNotificationIds(scope, filters, page) {
    if (scope.branchIds.length === 0) {
        return { ids: [], total: 0 };
    }
    const where = client_1.Prisma.sql `
    FROM "NotificationLog" n
    LEFT JOIN "SalesOrder" so ON so."id" = json_extract(n."data", '$.salesOrderId')
    WHERE n."organizationId" = ${scope.organizationId}
      AND ${ROW_BRANCH_SQL} IN (${client_1.Prisma.join(scope.branchIds)})
      ${filters.unreadOnly ? client_1.Prisma.sql `AND n."readAt" IS NULL` : client_1.Prisma.empty}
      ${filters.type ? client_1.Prisma.sql `AND n."type" = ${filters.type}` : client_1.Prisma.empty}
      ${filters.id ? client_1.Prisma.sql `AND n."id" = ${filters.id}` : client_1.Prisma.empty}`;
    const rows = await prisma_1.prisma.$queryRaw(page
        ? client_1.Prisma.sql `SELECT n."id" AS id ${where} ORDER BY n."createdAt" DESC, n."id" DESC LIMIT ${page.take} OFFSET ${page.skip}`
        : client_1.Prisma.sql `SELECT n."id" AS id ${where}`);
    const ids = rows.map((row) => row.id);
    if (!page) {
        return { ids, total: ids.length };
    }
    const countRows = await prisma_1.prisma.$queryRaw(client_1.Prisma.sql `SELECT COUNT(*) AS total ${where}`);
    return { ids, total: Number(countRows[0]?.total ?? 0) };
}
async function listNotificationLogs(organizationId, query, membershipBranchAccess) {
    const { page, limit, skip } = (0, pagination_1.getPagination)(query.page, query.limit);
    const scope = resolveNotificationScope(organizationId, membershipBranchAccess);
    if (scope.branchIds) {
        const restricted = { organizationId, branchIds: scope.branchIds };
        const [pageIds, unread] = await Promise.all([
            findVisibleNotificationIds(restricted, query, { skip, take: limit }),
            findVisibleNotificationIds(restricted, { unreadOnly: true }),
        ]);
        const rows = pageIds.ids.length
            ? await prisma_1.prisma.notificationLog.findMany({ where: { id: { in: pageIds.ids } } })
            : [];
        const byId = new Map(rows.map((row) => [row.id, row]));
        return {
            items: pageIds.ids.map((id) => byId.get(id)).filter((row) => Boolean(row)),
            pagination: (0, pagination_1.buildPagination)(page, limit, pageIds.total),
            unreadCount: unread.total,
        };
    }
    const where = {
        organizationId,
        ...(query.unreadOnly ? { readAt: null } : {}),
        ...(query.type ? { type: query.type } : {}),
    };
    const [items, totalItems, unreadCount] = await prisma_1.prisma.$transaction([
        prisma_1.prisma.notificationLog.findMany({
            where,
            orderBy: { createdAt: "desc" },
            skip,
            take: limit,
        }),
        prisma_1.prisma.notificationLog.count({ where }),
        prisma_1.prisma.notificationLog.count({ where: { organizationId, readAt: null } }),
    ]);
    return {
        items,
        pagination: (0, pagination_1.buildPagination)(page, limit, totalItems),
        unreadCount,
    };
}
async function markNotificationRead(organizationId, id, membershipBranchAccess) {
    const scope = resolveNotificationScope(organizationId, membershipBranchAccess);
    const existing = await prisma_1.prisma.notificationLog.findFirst({ where: { id, organizationId } });
    // Another branch's alert reads exactly like a missing one — no hint that it exists.
    const visible = existing &&
        (!scope.branchIds ||
            (await findVisibleNotificationIds({ organizationId, branchIds: scope.branchIds }, { id })).ids.length > 0);
    if (!existing || !visible) {
        throw ApiError_1.ApiError.notFound("Notification not found");
    }
    if (existing.readAt) {
        return existing;
    }
    return prisma_1.prisma.notificationLog.update({
        where: { id },
        data: { readAt: new Date() },
    });
}
async function markAllNotificationsRead(organizationId, membershipBranchAccess) {
    const scope = resolveNotificationScope(organizationId, membershipBranchAccess);
    if (scope.branchIds) {
        const { ids } = await findVisibleNotificationIds({ organizationId, branchIds: scope.branchIds }, { unreadOnly: true });
        if (ids.length === 0) {
            return { updatedCount: 0 };
        }
        const result = await prisma_1.prisma.notificationLog.updateMany({
            where: { organizationId, id: { in: ids }, readAt: null },
            data: { readAt: new Date() },
        });
        return { updatedCount: result.count };
    }
    const result = await prisma_1.prisma.notificationLog.updateMany({
        where: { organizationId, readAt: null },
        data: { readAt: new Date() },
    });
    return { updatedCount: result.count };
}
