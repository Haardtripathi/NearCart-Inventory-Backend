"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.sendFcmPush = sendFcmPush;
const messaging_1 = require("firebase-admin/messaging");
const firebase_1 = require("../config/firebase");
const prisma_1 = require("../config/prisma");
/** Firebase takes this many phones at once. */
const BATCH = 500;
const GONE = ["messaging/registration-token-not-registered", "messaging/invalid-registration-token"];
/** Straight to Firebase, without Expo in between. Tokens are stored as "fcm:<token>". Never throws. */
async function sendFcmPush(input) {
    try {
        const app = (0, firebase_1.getFirebaseApp)();
        if (!app) {
            console.warn(`[fcm-push] Firebase is not set up, so "${input.title}" went to no phone`);
            return;
        }
        for (let start = 0; start < input.tokens.length; start += BATCH) {
            const stored = input.tokens.slice(start, start + BATCH);
            const { responses } = await (0, messaging_1.getMessaging)(app).sendEachForMulticast({
                tokens: stored.map((token) => token.slice("fcm:".length)),
                notification: { title: input.title, body: input.body },
                // expo-notifications hands the app what stands in `body`, as JSON.
                data: { ...input.data, body: JSON.stringify(input.data ?? {}) },
                android: { priority: "high", notification: { channelId: input.channelId ?? "default", sound: "default" } },
            });
            const gone = stored.filter((_, index) => GONE.includes(responses[index]?.error?.code ?? ""));
            if (gone.length > 0)
                await prisma_1.prisma.deviceToken.deleteMany({ where: { expoPushToken: { in: gone } } });
            const failed = responses.find((response) => response.error && !GONE.includes(response.error.code));
            if (failed)
                console.warn(`[fcm-push] "${input.title}" did not reach every phone: ${failed.error?.code}`);
        }
    }
    catch (error) {
        console.warn(`[fcm-push] Could not send "${input.title}"`, error instanceof Error ? error.message : error);
    }
}
