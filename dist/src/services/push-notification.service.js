"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.resolveOrgStaffPushTokens = resolveOrgStaffPushTokens;
exports.sendPushToAdmins = sendPushToAdmins;
exports.sendPushToDriver = sendPushToDriver;
exports.sendPushToOrgStaff = sendPushToOrgStaff;
exports.sendPushToTokens = sendPushToTokens;
const prisma_1 = require("../config/prisma");
const branchAccess_1 = require("../utils/branchAccess");
const json_1 = require("../utils/json");
const fcm_push_service_1 = require("./fcm-push.service");
const EXPO_PUSH_API_URL = "https://exp.host/--/api/v2/push/send";
// Expo's documented max messages per request — see
// https://docs.expo.dev/push-notifications/sending-notifications/#push-tickets-request
const EXPO_PUSH_BATCH_SIZE = 100;
function chunk(items, size) {
    const chunks = [];
    for (let index = 0; index < items.length; index += size) {
        chunks.push(items.slice(index, index + size));
    }
    return chunks;
}
/**
 * Sends via Expo's push API (https://exp.host/--/api/v2/push/send), not Firebase Admin directly.
 *
 * Fixed 2026-07-27: this previously called `admin.messaging().sendEachForMulticast()` with the
 * tokens stored in `DeviceToken.expoPushToken` — but those are Expo push tokens
 * (`ExponentPushToken[...]`), a format only Expo's own push relay understands. Firebase Admin
 * expects raw FCM/APNs device registration tokens, which are a different value obtained via
 * `Notifications.getDevicePushTokenAsync()`, not `getExpoPushTokenAsync()`. Sending an Expo token
 * to Firebase Admin would silently fail (invalid-registration-token) for every single push. Since
 * every mobile client in this family is Expo-managed, using Expo's push API directly is simpler
 * and correct: no native FCM/APNs wiring needed client-side, no Firebase Admin credentials needed
 * for this feature at all.
 *
 * No-ops with a logged warning (not a thrown error) when there are no tokens to send to. Network/
 * API failures are caught here (same resilience posture as before) so a best-effort push never
 * turns into an unhandled rejection — every caller invokes this fire-and-forget (`void sendPush...`).
 */
async function sendPushToTokens(input) {
    if (input.tokens.length === 0) {
        return;
    }
    const fcmTokens = input.tokens.filter((token) => token.startsWith("fcm:"));
    if (fcmTokens.length > 0)
        await (0, fcm_push_service_1.sendFcmPush)({ ...input, tokens: fcmTokens });
    const validTokens = input.tokens.filter((token) => token.startsWith("ExponentPushToken["));
    if (validTokens.length === 0 && fcmTokens.length > 0)
        return;
    if (validTokens.length === 0) {
        console.warn(`[push-notification] No valid Expo push tokens among ${input.tokens.length} token(s) for "${input.title}" — skipping.`);
        return;
    }
    try {
        const staleTokens = [];
        for (const batch of chunk(validTokens, EXPO_PUSH_BATCH_SIZE)) {
            const messages = batch.map((token) => ({
                to: token,
                title: input.title,
                body: input.body,
                data: input.data,
                sound: "default",
                channelId: input.channelId ?? "default",
                priority: "high",
            }));
            const response = await fetch(EXPO_PUSH_API_URL, {
                method: "POST",
                headers: {
                    Accept: "application/json",
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(messages),
                signal: AbortSignal.timeout(10_000),
            });
            const payload = (await response.json().catch(() => null));
            if (!response.ok || !payload?.data) {
                console.warn(`[push-notification] Expo push API request failed with status ${response.status}`);
                continue;
            }
            payload.data.forEach((ticket, index) => {
                const token = batch[index];
                if (token && ticket.status === "error" && ticket.details?.error === "DeviceNotRegistered") {
                    staleTokens.push(token);
                }
            });
        }
        if (staleTokens.length > 0) {
            await prisma_1.prisma.deviceToken.deleteMany({ where: { expoPushToken: { in: staleTokens } } });
        }
    }
    catch (error) {
        console.warn(`[push-notification] Failed to send push "${input.title}" — continuing without it`, error);
    }
}
/**
 * The device tokens an org-staff alert should reach: ACTIVE members of the org, narrowed by the
 * optional audience. Exported for tests.
 */
async function resolveOrgStaffPushTokens(organizationId, audience = {}) {
    const memberships = await prisma_1.prisma.organizationMembership.findMany({
        where: {
            organizationId,
            status: "ACTIVE",
            ...(audience.roles ? { role: { in: [...audience.roles] } } : {}),
        },
        select: { userId: true, branchAccess: true },
    });
    const branchId = audience.branchId;
    const userIds = memberships
        .filter((membership) => !branchId || (0, branchAccess_1.hasBranchAccess)(membership.branchAccess, branchId))
        .map((membership) => membership.userId);
    if (userIds.length === 0) {
        return [];
    }
    const deviceTokens = await prisma_1.prisma.deviceToken.findMany({
        where: { ownerType: "USER", ownerId: { in: userIds } },
        select: { expoPushToken: true },
    });
    return deviceTokens.map((row) => row.expoPushToken);
}
/**
 * Sends to every device token of the org's active members (narrowed by `audience`). The org id is
 * always added to `data` so the Partner app can switch to the right organization before opening
 * whatever the alert is about — a member of several orgs otherwise landed in the wrong one.
 */
async function sendPushToOrgStaff(organizationId, payload, audience = {}) {
    const tokens = await resolveOrgStaffPushTokens(organizationId, audience);
    await sendPushToTokens({ ...payload, data: { ...payload.data, organizationId }, tokens });
}
/** Sends to every device token registered for the given driver id. */
async function sendPushToDriver(driverId, payload) {
    const deviceTokens = await prisma_1.prisma.deviceToken.findMany({
        where: { ownerType: "DRIVER", ownerId: driverId },
        select: { expoPushToken: true },
    });
    await sendPushToTokens({ ...payload, tokens: deviceTokens.map((row) => row.expoPushToken) });
}
const ADMIN_ALERT_DAYS = 90;
/** Tells NearCart's own admins: a line in the Admin app's alerts, and a push to their phones. */
async function sendPushToAdmins({ quiet, ...payload }) {
    // A list that can't be written must not keep an SOS off the phones.
    const alert = await prisma_1.prisma.adminAlert
        .create({ data: { type: payload.data?.type ?? "OTHER", title: payload.title, body: payload.body, data: (0, json_1.toNullableJsonValue)(payload.data) } })
        .catch((error) => {
        console.warn(`[push-notification] Could not save the admin alert "${payload.title}"`, error);
        return null;
    });
    void prisma_1.prisma.adminAlert
        .deleteMany({ where: { createdAt: { lt: new Date(Date.now() - ADMIN_ALERT_DAYS * 86_400_000) } } })
        .catch(() => undefined);
    const admins = await prisma_1.prisma.user.findMany({ where: { platformRole: "SUPER_ADMIN", isActive: true }, select: { id: true } });
    const devices = await prisma_1.prisma.deviceToken.findMany({
        where: { ownerType: "USER", ownerId: { in: admins.map((admin) => admin.id) } },
        select: { expoPushToken: true },
    });
    await sendPushToTokens({
        ...payload,
        channelId: quiet ? "default" : "order_alert",
        data: { ...payload.data, ...(alert ? { adminAlertId: alert.id } : {}) },
        tokens: devices.map((row) => row.expoPushToken),
    });
}
