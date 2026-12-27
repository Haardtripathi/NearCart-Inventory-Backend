"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.env = void 0;
require("dotenv/config");
const zod_1 = require("zod");
// "Today", daily earnings and sales trends are all worked out on the server's clock. The VPS runs
// in UTC, so without this every day started at 5:30 am for our (all-India) shops and drivers.
process.env.TZ ||= "Asia/Kolkata";
// `.optional()` alone only allows a var to be ABSENT, not blank — but a `.env` file's `KEY=`
// line (a common, standard way to document an available-but-unset var) is a present empty
// string, not undefined. Every `.string().min(1).optional()` field below crashed the whole
// server at boot on exactly this: RESEND_API_KEY= and REPLICATE_API_TOKEN= being present-but-
// blank failed min(1) even though they're meant to be optional. Coercing empty string to
// undefined first fixes the whole class of field, not just the two that happened to be blank
// tonight.
const optionalNonEmptyString = zod_1.z.preprocess((value) => (value === "" ? undefined : value), zod_1.z.string().trim().min(1).optional());
// Same fix, applied to `.url()` fields: `UPSTASH_REDIS_REST_URL=` and `NEARCART_SERVICE_URL=`
// (present-but-blank, same as any optional var documented-but-unset in a `.env` file) previously
// crashed the whole server at boot the exact same way `optionalNonEmptyString`'s doc comment
// above describes for RESEND_API_KEY/REPLICATE_API_TOKEN — `.url().optional()` alone only allows
// the key to be ABSENT, not blank, and Zod's `.url()` check rejects an empty string before
// `.optional()` ever gets a chance to apply. Found while wiring up the automated test suite's
// `.env.test` (which documents every optional var as `KEY=`, same convention as `.env.example`)
// — reproducible against the real `.env.example` template too, not test-only.
const optionalUrlString = zod_1.z.preprocess((value) => (value === "" ? undefined : value), zod_1.z.string().trim().url().optional());
const booleanFromEnv = zod_1.z.preprocess((value) => {
    if (typeof value === "boolean") {
        return value;
    }
    if (typeof value === "string") {
        const normalized = value.trim().toLowerCase();
        if (["1", "true", "yes", "on"].includes(normalized)) {
            return true;
        }
        if (["0", "false", "no", "off"].includes(normalized)) {
            return false;
        }
    }
    return value;
}, zod_1.z.boolean());
const envSchema = zod_1.z
    .object({
    DATABASE_URL: zod_1.z.string().min(1, "DATABASE_URL is required"),
    // Auth token for the hosted libSQL/Turso database referenced by DATABASE_URL. Optional since a
    // local `file:` SQLite URL (e.g. for tests) needs no auth — passed separately from the URL to
    // PrismaLibSql's Config object (see src/config/prisma.ts), mirroring NearCart/backend's setup.
    DATABASE_AUTH_TOKEN: zod_1.z.string().trim().optional(),
    PORT: zod_1.z.coerce.number().int().positive().default(5001),
    NODE_ENV: zod_1.z.enum(["development", "test", "production"]).default("development"),
    JWT_SECRET: zod_1.z.string().min(1, "JWT_SECRET is required"),
    JWT_EXPIRES_IN: zod_1.z.string().min(1).default("7d"),
    ADMIN_BOOTSTRAP_SECRET: zod_1.z.string().min(1, "ADMIN_BOOTSTRAP_SECRET is required"),
    /** Folder with the built Admin website; served under /admin when set. */
    ADMIN_WEB_DIR: optionalNonEmptyString,
    CORS_ORIGIN: zod_1.z.string().min(1).default("http://localhost:5173"),
    REDIS_URL: zod_1.z.string().trim().optional(),
    UPSTASH_REDIS_REST_URL: optionalUrlString,
    UPSTASH_REDIS_REST_TOKEN: optionalNonEmptyString,
    REDIS_KEY_PREFIX: zod_1.z.string().trim().min(1).default("nearcart"),
    LIBRETRANSLATE_URL: zod_1.z.string().trim().url().default("http://127.0.0.1:5000"),
    // Defaults on (2026-07-23 product decision) — requires LIBRETRANSLATE_URL to be reachable;
    // AUTO_TRANSLATE_FAIL_OPEN keeps writes succeeding (untranslated) if it isn't.
    AUTO_TRANSLATE_ON_WRITE: booleanFromEnv.default(true),
    AUTO_TRANSLATE_FAIL_OPEN: booleanFromEnv.default(true),
    TRANSLATION_CACHE_TTL_SECONDS: zod_1.z.coerce.number().int().positive().default(60 * 60 * 24 * 30),
    CLOUDINARY_CLOUD_NAME: optionalNonEmptyString,
    CLOUDINARY_API_KEY: optionalNonEmptyString,
    CLOUDINARY_API_SECRET: optionalNonEmptyString,
    CLOUDINARY_UPLOAD_FOLDER: zod_1.z.string().trim().min(1).default("nearcart-inventory"),
    IMAGE_UPLOAD_MAX_BYTES: zod_1.z.coerce.number().int().positive().default(5 * 1024 * 1024),
    MARKETPLACE_INTERNAL_TOKEN: optionalNonEmptyString,
    // Outbound reverse notification webhook (this backend -> NearCart) — same shared secret as
    // MARKETPLACE_INTERNAL_TOKEN authenticates NearCart's inbound calls to us, reused here for
    // the reverse direction so no second secret is needed.
    NEARCART_SERVICE_URL: optionalUrlString,
    FIREBASE_PROJECT_ID: optionalNonEmptyString,
    FIREBASE_CLIENT_EMAIL: optionalNonEmptyString,
    FIREBASE_PRIVATE_KEY: optionalNonEmptyString,
    SMTP_HOST: optionalNonEmptyString,
    SMTP_PORT: zod_1.z.coerce.number().int().positive().default(587),
    SMTP_SECURE: booleanFromEnv.default(false),
    SMTP_USER: optionalNonEmptyString,
    SMTP_PASS: optionalNonEmptyString,
    SMTP_FROM: zod_1.z.string().trim().min(1).default("NearCart Inventory <no-reply@nearcart.app>"),
    // Highest priority when set — see utils/mailer.ts. Added 2026-08-01 after confirming that
    // even Brevo's own SMTP relay (smtp-relay.brevo.com:587) gets ETIMEDOUT on some Render
    // service instances despite working fine on others with identical credentials — a real
    // per-service network egress restriction, not a config issue. Brevo's HTTP API isn't
    // affected since it's a normal HTTPS call, same reasoning as RESEND_API_KEY below but with
    // Brevo's un-restricted-recipient free tier instead of Resend's own-email-only sandbox.
    BREVO_API_KEY: optionalNonEmptyString,
    BREVO_FROM: zod_1.z.string().trim().min(1).default("NearCart Inventory <no-reply@nearcart.app>"),
    // Preferred over raw SMTP when BREVO_API_KEY is unset — see utils/mailer.ts. Resend's HTTP
    // API isn't affected by SMTP-port blocking either, but its free tier restricts sending to
    // the account's own email until a domain is verified there.
    RESEND_API_KEY: optionalNonEmptyString,
    // "onboarding@resend.dev" is Resend's own shared sending address, usable before you've
    // verified a custom domain with them — fine for getting OTP emails working immediately;
    // swap to a verified domain address once one is set up.
    RESEND_FROM: zod_1.z.string().trim().min(1).default("NearCart Inventory <onboarding@resend.dev>"),
    OTP_TTL_MINUTES: zod_1.z.coerce.number().int().positive().default(10),
    OTP_RESEND_COOLDOWN_SECONDS: zod_1.z.coerce.number().int().positive().default(60),
    OTP_MAX_ATTEMPTS: zod_1.z.coerce.number().int().positive().default(5),
    // How long a bridged/created PENDING SalesOrder waits for shop confirmation before the
    // order-confirmation-sweep cron auto-rejects it (see jobs/order-confirmation-sweep.ts).
    ORDER_CONFIRMATION_TIMEOUT_MINUTES: zod_1.z.coerce.number().int().positive().default(10),
    // So many customer orders in a row without an answer, and the shop is closed on NearCart for the
    // day (the owner is told and can open again). 0 = never.
    SHOP_AUTO_CLOSE_AFTER_MISSED: zod_1.z.coerce.number().int().min(0).default(2),
    // Apps older than ..._MIN_VERSION are asked to update before they go on; older than
    // ..._LATEST_VERSION see a hint. Empty = nothing.
    PARTNER_APP_MIN_VERSION: zod_1.z.string().trim().default(""),
    PARTNER_APP_LATEST_VERSION: zod_1.z.string().trim().default(""),
    PARTNER_APP_URL: zod_1.z.string().trim().default("https://play.google.com/store/apps/details?id=com.nearcart.inventory"),
    DRIVER_APP_MIN_VERSION: zod_1.z.string().trim().default(""),
    DRIVER_APP_LATEST_VERSION: zod_1.z.string().trim().default(""),
    DRIVER_APP_URL: zod_1.z.string().trim().default("https://play.google.com/store/apps/details?id=com.nearcart.driver"),
    // "Order for later": a driver is called this long before the hour the customer chose.
    SCHEDULED_DRIVER_LEAD_MINUTES: zod_1.z.coerce.number().min(0).max(120).default(20),
    // Minutes between "I'm at the door" and "customer not reachable": time to come down or call back.
    DROP_WAIT_MINUTES: zod_1.z.coerce.number().min(0).default(5),
    // An order still on the road this long after pickup is late: the driver and the shop hear about
    // it, and 30 minutes later the NearCart admins too.
    DELIVERY_LATE_MINUTES: zod_1.z.coerce.number().positive().default(45),
    // How long a partial-fulfilment proposal (shop: "I can only supply 3 of your 5 items") waits
    // for the customer to accept or refuse before the order-confirmation sweep expires it and
    // cancels the order — see utils/partialFulfilment.ts and jobs/order-confirmation-sweep.ts.
    // Deliberately longer than ORDER_CONFIRMATION_TIMEOUT_MINUTES: that deadline is a shop SLA,
    // this one is a human customer who has to read a push notification and make a decision.
    // Proposing rewrites `SalesOrder.confirmationDeadlineAt` to the proposal's `expiresAt` so the
    // existing every-minute sweep fires at exactly the right moment either way.
    PARTIAL_FULFILMENT_TIMEOUT_MINUTES: zod_1.z.coerce.number().int().positive().default(30),
    // How long a shop has to price the photo items on a new order (then confirm it).
    PHOTO_PRICING_TIMEOUT_MINUTES: zod_1.z.coerce.number().int().positive().default(15),
    // How long the shop waits at most while the customer adds forgotten items to a new order.
    ADD_ITEMS_HOLD_MINUTES: zod_1.z.coerce.number().positive().default(5),
    // Max distance (km) a driver's last known location may be from a branch's pickup point to be
    // considered for nearest-free-driver auto-assignment (see sales-orders driver-matching logic).
    // 5 km (owner, 2026-12-19): the ride to the shop isn't paid, so nobody should ride far for it.
    DRIVER_MATCH_RADIUS_KM: zod_1.z.coerce.number().positive().default(5),
    // Bug found live during the 2026-08-09 scenario sweep ("driver location stops updating
    // mid-delivery"): `Driver.lastLocationAt` is written on every location ping (see
    // driver-orders.service.ts updateDriverLocation) but was never read anywhere — a driver whose
    // app died/lost network hours ago while still toggled "available" kept matching as the
    // "nearest" free driver for new orders using coordinates that were no longer anywhere close to
    // true. The app pings roughly once a minute while online (see updateDriverLocation's own
    // comment), so anything past a few missed pings is a real signal something's wrong, not just
    // normal jitter. Only guards the auto-match query (see findNearestFreeDriver/
    // findNearestUnassignedOrderForDriver in sales-orders.service.ts /
    // driver-orders.service.ts) — a live "this driver's tracked location is stale" indicator on
    // the staff/customer delivery-tracking UI is a separate, larger product decision (what should
    // dispatch/the customer see, and should it auto-flag or auto-reassign?) intentionally left
    // unaddressed here.
    DRIVER_LOCATION_STALE_MINUTES: zod_1.z.coerce.number().positive().default(10),
    // An "online" driver whose phone hasn't reported a location for this long (app killed, phone
    // off, screen locked for ages) is switched offline by the watchdog and told so by push —
    // otherwise they believe they're waiting for orders while dispatch silently skips them.
    DRIVER_AUTO_OFFLINE_MINUTES: zod_1.z.coerce.number().positive().default(30),
    // How long a SalesOrder may sit READY with the same assignedDriverId before the
    // driver-assignment watchdog sweep (jobs/driver-assignment-watchdog.ts) treats the driver as
    // non-responsive and reassigns — see registerDriverAssignmentWatchdog's doc comment for the
    // full rationale. Deliberately much longer than the driver app's own ~25s client-side
    // decline countdown: this is a backstop for a driver who never engaged with the assignment at
    // all (app closed, push never arrived, phone off), not a substitute for that faster
    // in-app flow, so it needs enough slack for a genuinely-busy driver who simply hasn't opened
    // the app yet or is still en route to pickup.
    DRIVER_ASSIGNMENT_STALE_MINUTES: zod_1.z.coerce.number().positive().default(10),
    // Same backstop, for an assignment the driver ACCEPTED (POST /driver/orders/:id/accept) but
    // hasn't reached the shop for yet. 10 minutes is not enough to ride to a shop up to
    // DRIVER_MATCH_RADIUS_KM away, and an accepted driver riding with the phone locked sends no
    // location — they used to lose the order (and be switched offline) on the way.
    DRIVER_ACCEPTED_STALE_MINUTES: zod_1.z.coerce.number().positive().default(45),
    // Offer expiry (2026-12-09): an assignment the driver hasn't accepted within this many seconds
    // is released and re-dispatched (checked on every dispatch tick, see jobs/dispatch-tick.ts).
    // ONLY for drivers whose app has declared it sends accepts (X-Driver-Client-Caps: accept, see
    // driver-orders/driver-client-caps.ts) — older app builds never call accept, so their drivers
    // keep the DRIVER_ASSIGNMENT_STALE_MINUTES window above.
    DRIVER_OFFER_TIMEOUT_SECONDS: zod_1.z.coerce.number().int().min(30).default(90),
    // A driver who lets this many offers expire (or auto-declines them by the in-app countdown)
    // within DRIVER_MISSED_OFFER_WINDOW_MINUTES is switched offline — they're not looking at the
    // phone, and every missed offer delays a customer's order. Manual declines don't count.
    DRIVER_MISSED_OFFER_LIMIT: zod_1.z.coerce.number().int().positive().default(3),
    DRIVER_MISSED_OFFER_WINDOW_MINUTES: zod_1.z.coerce.number().positive().default(30),
    // Fallback/legacy flat per-delivery payout — no longer the primary pricing mechanism. Now that
    // `SalesOrder.driverDeliveryFee` is computed and persisted per order at mark-ready time (see
    // computeDriverFare in sales-orders.service.ts), this rate is only used for orders whose
    // `driverDeliveryFee` is null — i.e. rows created before this column existed, or where
    // branch/deliveryAddress coordinates were missing so no distance-based fare could be computed.
    // See getDriverEarningsSummary in driver-orders.service.ts for the fallback logic.
    DRIVER_DELIVERY_FEE: zod_1.z.coerce.number().nonnegative().default(30),
    // Distance-based driver fare model: computeDriverFare(distanceKm) in sales-orders.service.ts
    // clamps `DRIVER_FARE_BASE + DRIVER_FARE_PER_KM * distanceKm` between DRIVER_FARE_MIN and
    // DRIVER_FARE_MAX, computed once at mark-ready time and persisted on the order (see
    // SalesOrder.driverDeliveryFee / estimatedDistanceKm doc comments in schema.prisma).
    DRIVER_FARE_BASE: zod_1.z.coerce.number().nonnegative().default(20),
    DRIVER_FARE_PER_KM: zod_1.z.coerce.number().nonnegative().default(8),
    DRIVER_FARE_MIN: zod_1.z.coerce.number().nonnegative().default(20),
    DRIVER_FARE_MAX: zod_1.z.coerce.number().positive().default(150),
    // Delivery batching (2026-09-26, modules/dispatch). Per-trip driver pay adds this for every
    // stop beyond one pickup + one drop. DISPATCH_BATCHING_ENABLED=false is the kill switch: every
    // assignment goes back to the old one-order-per-driver nearest-free-driver path.
    DRIVER_FARE_EXTRA_STOP: zod_1.z.coerce.number().nonnegative().default(10),
    DISPATCH_BATCHING_ENABLED: zod_1.z
        .enum(["true", "false"])
        .default("true")
        .transform((value) => value === "true"),
    // Owner's decision 2026-12-19: a photo at pickup and at every delivery, kept 90 days. Switch on
    // only once drivers have an app that can take the pickup photo — older ones can't collect.
    DRIVER_PHOTOS_REQUIRED: zod_1.z
        .enum(["true", "false"])
        .default("false")
        .transform((value) => value === "true"),
    // Owner's rule 2026-12-23: the driver pays the shop for the goods at pickup (modules/goods-payments).
    // Switch on only once drivers and shops have the apps for it: older ones can't pay or answer.
    DRIVER_GOODS_PAYMENT_ENABLED: booleanFromEnv.default(false),
    DRIVER_PICKUP_PACKAGE_PROOF_REQUIRED: zod_1.z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
    DRIVER_PHOTO_RETENTION_DAYS: zod_1.z.coerce.number().int().positive().default(90),
    DRIVER_PROOF_PRIVATE_STORAGE: booleanFromEnv.default(true),
    ISSUE_PHOTO_RETENTION_DAYS: zod_1.z.coerce.number().int().positive().default(90),
    DISPATCH_TICK_SECONDS: zod_1.z.coerce.number().int().min(5).max(59).default(20),
    DISPATCH_HOLD_MINUTES: zod_1.z.coerce.number().nonnegative().default(8),
    DISPATCH_RUSH_EXTRA_HOLD_MINUTES: zod_1.z.coerce.number().nonnegative().default(3),
    DISPATCH_SAVER_MAX_EXTRA_MINUTES: zod_1.z.coerce.number().nonnegative().default(10),
    DISPATCH_STANDARD_MAX_EXTRA_MINUTES: zod_1.z.coerce.number().nonnegative().default(1),
    DISPATCH_SAME_CUSTOMER_MAX_EXTRA_MINUTES: zod_1.z.coerce.number().nonnegative().default(15),
    DISPATCH_MIN_SAVING_RATIO: zod_1.z.coerce.number().min(0).max(0.9).default(0.25),
    DISPATCH_SPEED_KMH: zod_1.z.coerce.number().positive().default(18),
    DISPATCH_ROAD_FACTOR: zod_1.z.coerce.number().min(1).default(1.3),
    DISPATCH_PICKUP_DWELL_MINUTES: zod_1.z.coerce.number().nonnegative().default(3),
    DISPATCH_DROP_DWELL_MINUTES: zod_1.z.coerce.number().nonnegative().default(2),
    // Driver access-token lifetime is deliberately short (unlike JWT_EXPIRES_IN's 7d default for
    // org staff) now that DriverRefreshToken (see utils/driverRefreshToken.ts) provides real
    // months-long session longevity via rotation — the access token only needs to bridge the gap
    // between refreshes.
    DRIVER_JWT_EXPIRES_IN: zod_1.z.string().min(1).default("1d"),
    // "Months" tenor for a driver's rotating refresh session, mirroring NearCart/backend's
    // AUTH_REFRESH_TTL_DAYS for the same reason (long-lived mobile sessions).
    DRIVER_REFRESH_TTL_DAYS: zod_1.z.coerce.number().int().positive().default(90),
    // Lifetime of the narrowly-scoped token issued to a PENDING_VERIFICATION driver (at
    // registration, and again on every login attempt while still pending) that authenticates ONLY
    // the vehicle-photo/license evidence-submission endpoints — see driverJwt.ts's
    // signDriverVerificationPendingToken and driverVerificationAuth.middleware.ts. Long enough that
    // a driver gathering documents over a few days doesn't get locked out mid-onboarding (a fresh
    // one is reissued on every pending login attempt anyway), short enough that a token from a
    // long-abandoned registration doesn't stay usable indefinitely.
    DRIVER_VERIFICATION_PENDING_JWT_EXPIRES_IN: zod_1.z.string().min(1).default("14d"),
    // Server-side Google Maps key: reverse-geocoding a dropped pin into address fields (branch
    // location picker) and Places Text/Nearby Search for shop-photo verification
    // (placeLocationMatch check in POST /branches/:id/verification/photo). Optional — when unset,
    // reverse-geocode calls fail closed (caller keeps the manual address fields, which are always
    // editable regardless) and placeLocationMatch/matchedPlaceCandidates come back empty with a
    // reason string rather than throwing.
    GOOGLE_MAPS_API_KEY: optionalNonEmptyString,
    // Shop-photo clarity/name-OCR (POST /branches/:id/verification/photo) and driver
    // vehicle-photo/license OCR (POST /driver/verification/*). Leave unset to run in stub mode —
    // those endpoints return a clear 503 { error: "verification_unavailable" } instead of
    // crashing the server. Mirrors the CLOUDINARY_* stub-mode convention above exactly: the
    // feature is fully wired end-to-end and activates the instant a real token is set here, no
    // further code changes needed.
    REPLICATE_API_TOKEN: optionalNonEmptyString,
})
    .refine((values) => (!!values.UPSTASH_REDIS_REST_URL && !!values.UPSTASH_REDIS_REST_TOKEN) ||
    (!values.UPSTASH_REDIS_REST_URL && !values.UPSTASH_REDIS_REST_TOKEN), {
    message: "UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN must be set together when using Upstash REST",
    path: ["UPSTASH_REDIS_REST_URL"],
})
    .refine((values) => (!!values.CLOUDINARY_CLOUD_NAME && !!values.CLOUDINARY_API_KEY && !!values.CLOUDINARY_API_SECRET) ||
    (!values.CLOUDINARY_CLOUD_NAME && !values.CLOUDINARY_API_KEY && !values.CLOUDINARY_API_SECRET), {
    message: "CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET must be set together when enabling uploads",
    path: ["CLOUDINARY_CLOUD_NAME"],
})
    .refine((values) => (!!values.SMTP_HOST && !!values.SMTP_USER && !!values.SMTP_PASS) || !values.SMTP_HOST, {
    message: "SMTP_USER and SMTP_PASS must be set together with SMTP_HOST when enabling email delivery",
    path: ["SMTP_HOST"],
})
    .refine((values) => {
    const urlLower = values.DATABASE_URL.toLowerCase();
    const isRemote = urlLower.startsWith("libsql://") || urlLower.startsWith("https://");
    if (isRemote && !values.DATABASE_AUTH_TOKEN) {
        return false;
    }
    return true;
}, {
    message: "DATABASE_AUTH_TOKEN is required for remote libSQL/Turso database URLs",
    path: ["DATABASE_AUTH_TOKEN"],
});
const parsed = envSchema.safeParse({
    ...process.env,
    LIBRETRANSLATE_URL: process.env.LIBRETRANSLATE_URL ?? process.env.LIBRETRANSLATE_ENDPOINT,
});
if (!parsed.success) {
    console.error("Invalid environment configuration", parsed.error.flatten().fieldErrors);
    throw new Error("Invalid environment configuration");
}
exports.env = parsed.data;
