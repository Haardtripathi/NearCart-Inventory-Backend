import { AppFeedbackStatus, AuditAction, type AppFeedback, type AppFeedbackKind, type AppFeedbackSource, type Prisma } from "@prisma/client";

import { prisma } from "../../config/prisma";
import { askNearCart } from "../../services/nearcart-client";
import { sendPushToDriver, sendPushToTokens } from "../../services/push-notification.service";
import { ApiError } from "../../utils/ApiError";
import { buildPagination, getPagination } from "../../utils/pagination";
import { clearDiscardedPhotos, discardFeedbackPhotos, photoLinks } from "../app-feedback/app-feedback.service";
import { createAuditLog } from "../audit/audit.service";

const STATUS_WORDS: Record<AppFeedbackStatus, string> = { NEW: "New", LOOKING: "Looking into it", PLANNED: "Planned", DONE: "Done", NOT_NOW: "Not now" };
const FROM: Record<AppFeedbackSource, string> = { CUSTOMER: "a customer's", SHOP: "a shop's", DRIVER: "a driver's" };
const CLOSED: AppFeedbackStatus[] = [AppFeedbackStatus.DONE, AppFeedbackStatus.NOT_NOW];
const MAX_SHOPS_FOUND = 100;

/** Without the name: this log stays after the person's account is deleted. */
const named = (row: AppFeedback) => `${FROM[row.source]} ${row.kind === "BUG" ? "app problem" : "idea"}`;

type Shop = { id: string; name: string; phone: string | null };
async function shopsOf(rows: AppFeedback[]) {
  const ids = [...new Set(rows.flatMap((row) => row.organizationId ?? []))];
  const shops = ids.length ? await prisma.organization.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, phone: true } }) : [];
  return new Map(shops.map((shop) => [shop.id, shop]));
}

function rowView(row: AppFeedback, photoCount: number, shop: Shop | undefined) {
  return {
    id: row.id,
    source: row.source,
    kind: row.kind,
    status: row.status,
    text: row.text,
    photoCount,
    reporterName: row.reporterName,
    // Shop people have no number of their own here.
    reporterPhone: row.reporterPhone ?? shop?.phone ?? null,
    organizationId: row.organizationId,
    organizationName: shop?.name ?? null,
    answered: row.answer !== null,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Reading the reports counts as reading their alert: while one is unread, no new one is made. */
async function readFeedbackAlerts() {
  await prisma.adminAlert
    .updateMany({ where: { type: "APP_FEEDBACK", readAt: null }, data: { readAt: new Date() } })
    .catch((error: unknown) => console.warn("[app-feedback] Could not mark the alerts as read", error));
}

export async function listAdminFeedback(query: {
  page: number; limit: number; search?: string; kind?: AppFeedbackKind; source?: AppFeedbackSource; status?: AppFeedbackStatus;
}) {
  await readFeedbackAlerts();
  const { page, limit, skip } = getPagination(query.page, query.limit);
  const contains = { contains: query.search };
  const shopsFound = query.search
    ? await prisma.organization.findMany({ where: { OR: [{ name: contains }, { phone: contains }] }, select: { id: true }, take: MAX_SHOPS_FOUND })
    : [];
  const where: Prisma.AppFeedbackWhereInput = {
    kind: query.kind,
    source: query.source,
    status: query.status,
    ...(query.search
      ? { OR: [{ text: contains }, { reporterName: contains }, { reporterPhone: contains }, { organizationId: { in: shopsFound.map((shop) => shop.id) } }] }
      : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.appFeedback.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip, take: limit, include: { _count: { select: { photos: true } } } }),
    prisma.appFeedback.count({ where }),
  ]);
  const shops = await shopsOf(rows);
  return {
    items: rows.map((row) => rowView(row, row._count.photos, shops.get(row.organizationId ?? ""))),
    pagination: buildPagination(page, limit, total),
  };
}

export async function getAdminFeedback(id: string) {
  await readFeedbackAlerts();
  const row = await prisma.appFeedback.findUnique({ where: { id }, include: { photos: { orderBy: { position: "asc" } } } });
  if (!row) throw ApiError.notFound("Report not found");
  return {
    ...rowView(row, row.photos.length, (await shopsOf([row])).get(row.organizationId ?? "")),
    reporterId: row.reporterId,
    photos: photoLinks(row.photos),
    answer: row.answer,
    answeredAt: row.answeredAt?.toISOString() ?? null,
    answerSeen: row.answerSeenAt !== null,
    privateNote: row.privateNote,
    appVersion: row.appVersion,
    device: row.device,
    screen: row.screen,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function updateAdminFeedback(adminId: string, id: string, edit: { status?: AppFeedbackStatus; answer?: string; privateNote?: string }) {
  const answered = await prisma.$transaction(async (tx) => {
    // A write first: it takes the lock, so Save pressed twice doesn't tell the sender twice.
    const { count } = await tx.appFeedback.updateMany({ where: { id }, data: { updatedAt: new Date() } });
    if (!count) throw ApiError.notFound("Report not found");
    const before = await tx.appFeedback.findUniqueOrThrow({ where: { id } });

    const data: Prisma.AppFeedbackUpdateInput = {};
    const did: string[] = [];
    if (edit.status && edit.status !== before.status) {
      data.status = edit.status;
      data.closedAt = CLOSED.includes(edit.status) ? (before.closedAt ?? new Date()) : null;
      did.push(`Set to "${STATUS_WORDS[edit.status]}"`);
    }
    const newAnswer = edit.answer !== undefined && edit.answer !== before.answer;
    if (newAnswer) {
      Object.assign(data, { answer: edit.answer, answeredAt: new Date(), answerSeenAt: null });
      did.push(before.answer === null ? "Answered" : "Changed the answer");
    }
    if (edit.privateNote !== undefined && (edit.privateNote || null) !== before.privateNote) {
      data.privateNote = edit.privateNote || null;
      did.push("Changed the private note");
    }
    if (did.length === 0) return null;
    await tx.appFeedback.update({ where: { id }, data });
    // No organizationId: a shop's own activity list would show it to colleagues.
    await createAuditLog(tx, {
      actorUserId: adminId, action: AuditAction.UPDATE, entityType: "AppFeedback", entityId: id,
      ...(data.status ? { before: { status: before.status }, after: { status: edit.status } } : {}),
      meta: { summary: `${did.join(", ")}: ${named(before)}` },
    });
    return newAnswer ? before : null;
  });
  // The answer is saved and stands in the app, whether or not the phone rings.
  const senderTold = answered
    ? await tellSender(answered).then(() => true, (error: unknown) => {
        console.warn(`[app-feedback] Could not tell the sender of report ${id} about the answer`, error);
        return false;
      })
    : null;
  return { ...(await getAdminFeedback(id)), senderTold };
}

/** Says that there is an answer, not what it says: it shows on a locked phone. */
async function tellSender({ id, source, reporterId, organizationId }: AppFeedback) {
  if (source === "CUSTOMER") {
    await askNearCart("/api/internal/admin/feedback-answered", { method: "POST", body: { customerId: reporterId, feedbackId: id } });
    return;
  }
  const payload = {
    title: "NearCart answered you",
    body: "Open the app to read the answer.",
    data: { type: "APP_FEEDBACK_ANSWER", feedbackId: id, ...(organizationId ? { organizationId } : {}) },
  };
  if (source === "DRIVER") {
    await sendPushToDriver(reporterId, payload);
    return;
  }
  // Only the person who wrote, not their shop.
  const devices = await prisma.deviceToken.findMany({ where: { ownerType: "USER", ownerId: reporterId }, select: { expoPushToken: true } });
  await sendPushToTokens({ ...payload, tokens: devices.map((device) => device.expoPushToken) });
}

export async function deleteAdminFeedback(adminId: string, id: string) {
  await prisma.$transaction(async (tx) => {
    await discardFeedbackPhotos(tx, { feedbackId: id });
    const row = await tx.appFeedback.findUnique({ where: { id } });
    if (!row) throw ApiError.notFound("Report not found");
    await tx.appFeedback.delete({ where: { id } });
    await createAuditLog(tx, { actorUserId: adminId, action: AuditAction.DELETE, entityType: "AppFeedback", entityId: id, meta: { summary: `Deleted ${named(row)}` } });
  });
  void clearDiscardedPhotos();
  return { ok: true };
}
