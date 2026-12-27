"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.tellAdminsAboutWaitingDriver = tellAdminsAboutWaitingDriver;
exports.tellAdminsAboutChangedDriver = tellAdminsAboutChangedDriver;
exports.tellAdminsAboutUncheckedPhoto = tellAdminsAboutUncheckedPhoto;
exports.tellOtherPhones = tellOtherPhones;
exports.tellAdminsAboutPapers = tellAdminsAboutPapers;
exports.tellDriverAboutDecision = tellDriverAboutDecision;
const prisma_1 = require("../config/prisma");
const mailer_1 = require("../utils/mailer");
const push_notification_service_1 = require("./push-notification.service");
/** The sign-up and the admin's decision are already saved: a message that fails must not undo them. */
function warn(about) {
    return (error) => console.warn(`[driver-notices] ${about}`, error);
}
/** Tells the NearCart admins that a new driver is waiting for them. */
async function tellAdminsAboutWaitingDriver(driver, shopName) {
    const title = `New driver waiting: ${driver.fullName}`;
    void (0, push_notification_service_1.sendPushToAdmins)({
        title,
        body: "Tap to see their photos and papers.",
        data: { type: "DRIVER_WAITING", driverId: driver.id },
    }).catch(warn(`Could not push about waiting driver ${driver.id}`));
    const admins = await prisma_1.prisma.user
        .findMany({ where: { platformRole: "SUPER_ADMIN", isActive: true }, select: { email: true } })
        .catch(() => []);
    const lines = [
        `${driver.fullName} signed up as a driver and can't log in until you approve them.`,
        `Phone: ${driver.phone}`,
        `Vehicle: ${driver.vehicleType}, ${driver.vehicleNumber}`,
        ...(shopName ? [`Joined with a store code from ${shopName}.`] : []),
        "Open NearCart Admin to decide.",
    ];
    for (const admin of admins) {
        await (0, mailer_1.sendMail)({ to: admin.email, subject: title, ...(0, mailer_1.renderNoticeEmail)({ heading: title, lines }) }).catch(warn(`Could not email an admin about waiting driver ${driver.id}`));
    }
}
/** An approved driver rides something else now: the papers the admin looked at were for the old one. */
async function tellAdminsAboutChangedDriver(before, vehicle) {
    await (0, push_notification_service_1.sendPushToAdmins)({
        title: `${before.fullName} has a new vehicle`,
        body: `${vehicle}. Before: ${before.vehicleType} ${before.vehicleNumber}. A new photo comes soon.`,
        data: { type: "DRIVER_WAITING", driverId: before.id },
    }).catch(warn(`Could not push about the new vehicle of driver ${before.id}`));
}
/** The photo reader is down, so only a person can look at this one. Nobody new: they get one alert when all their papers are there. */
async function tellAdminsAboutUncheckedPhoto(driver, what) {
    const current = await prisma_1.prisma.driver.findUnique({ where: { id: driver.id }, select: { status: true } }).catch(() => null);
    if (current?.status === "PENDING_VERIFICATION")
        return;
    await (0, push_notification_service_1.sendPushToAdmins)({
        title: `Look at a photo from ${driver.fullName}`,
        body: `The automatic check is down. Look at the new ${what} photo${what === "licence" ? " and type until when it is valid" : ""}.`,
        data: { type: "DRIVER_WAITING", driverId: driver.id },
    }).catch(warn(`Could not push about the ${what} photo of driver ${driver.id}`));
}
/** The phones a driver is logged out on, because the account was opened on a new one. */
function tellOtherPhones(tokens) {
    if (!tokens.length)
        return;
    void (0, push_notification_service_1.sendPushToTokens)({
        tokens,
        title: "Logged in on another phone",
        body: "This phone gets no more orders. Not you? Log in here and change your password.",
        data: { type: "DRIVER_ACCOUNT" },
        channelId: "order_alert",
    }).catch(warn("Could not push about a login on another phone"));
}
/** A waiting driver sent papers: all of them for the first time, or a new one after "please fix this". */
async function tellAdminsAboutPapers(driver, asked) {
    await (0, push_notification_service_1.sendPushToAdmins)({
        title: asked ? `${driver.fullName} sent new papers` : `${driver.fullName} added their photos`,
        body: asked ? `You asked: ${asked}` : "Everything is there. Tap to check it and approve.",
        data: { type: asked ? "DRIVER_FIXED" : "DRIVER_PAPERS", driverId: driver.id },
    }).catch(warn(`Could not push about the papers of driver ${driver.id}`));
}
/** Tells a driver what the admin decided, on their phone and by email. */
async function tellDriverAboutDecision(driver, decision, reason) {
    const messages = {
        ASK_FIX: ["Fix one thing in your sign-up", `${reason ?? ""} Log in to NearCart Driver to send it again.`.trim()],
        REJECTED: ["Your driver sign-up wasn't approved", reason ? `Reason: ${reason}` : "Contact NearCart support to find out why."],
        APPROVED: ["You're approved", "Log in to NearCart Driver and start delivering."],
        ACTIVE_AGAIN: ["Your driver account works again", "Log in to NearCart Driver to start delivering."],
        SUSPENDED: [
            "Your driver account is suspended",
            `You can't log in or get orders for now. ${reason ? `Reason: ${reason}` : "Contact NearCart support to find out why."}`,
        ],
    };
    const [title, body] = messages[decision];
    void (0, push_notification_service_1.sendPushToDriver)(driver.id, { title, body, data: { type: "DRIVER_ACCOUNT" }, channelId: "order_alert" }).catch(warn(`Could not push the decision to driver ${driver.id}`));
    if (driver.email) {
        void (0, mailer_1.sendMail)({ to: driver.email, subject: title, ...(0, mailer_1.renderNoticeEmail)({ heading: title, lines: [body] }) }).catch(warn(`Could not email the decision to driver ${driver.id}`));
    }
}
