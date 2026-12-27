"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.listIndustries = listIndustries;
exports.createIndustry = createIndustry;
exports.updateIndustry = updateIndustry;
exports.serializeDriver = serializeDriver;
exports.driverWarnings = driverWarnings;
exports.listPlatformDrivers = listPlatformDrivers;
exports.getDriverOrThrow = getDriverOrThrow;
exports.verifyPlatformDriver = verifyPlatformDriver;
exports.setDriverLicenceDate = setDriverLicenceDate;
exports.listPlatformOrganizations = listPlatformOrganizations;
exports.suspendPlatformDriver = suspendPlatformDriver;
exports.askOrRejectDriver = askOrRejectDriver;
const client_1 = require("@prisma/client");
const prisma_1 = require("../../config/prisma");
const localization_1 = require("../../utils/localization");
const translations_1 = require("../../utils/translations");
const json_1 = require("../../utils/json");
const slug_1 = require("../../utils/slug");
const autoTranslate_1 = require("../../utils/autoTranslate");
const ApiError_1 = require("../../utils/ApiError");
const pagination_1 = require("../../utils/pagination");
const audit_service_1 = require("../audit/audit.service");
const driver_notices_service_1 = require("../../services/driver-notices.service");
const driver_account_deletion_service_1 = require("../driver-auth/driver-account-deletion.service");
const driver_orders_service_1 = require("../driver-orders/driver-orders.service");
const driver_ratings_service_1 = require("../drivers/driver-ratings.service");
const licence_validity_1 = require("../driver-verification/licence-validity");
const push_notification_service_1 = require("../../services/push-notification.service");
function serializeIndustry(industry, localeContext) {
    return (0, localization_1.serializeLocalizedEntity)(industry, localeContext);
}
async function getIndustryWithTranslations(industryId) {
    return prisma_1.prisma.industry.findUniqueOrThrow({
        where: {
            id: industryId,
        },
        include: {
            translations: {
                orderBy: {
                    language: "asc",
                },
            },
        },
    });
}
async function listIndustries(localeContext) {
    const industries = await prisma_1.prisma.industry.findMany({
        orderBy: {
            name: "asc",
        },
        include: {
            translations: {
                orderBy: {
                    language: "asc",
                },
            },
        },
    });
    return industries.map((industry) => serializeIndustry(industry, localeContext));
}
async function createIndustry(input, localeContext) {
    const translations = await (0, autoTranslate_1.enrichWithAutoTranslations)({
        baseName: input.name,
        baseDescription: input.description,
        existingTranslations: input.translations,
    });
    const industry = await prisma_1.prisma.$transaction(async (tx) => {
        const created = await tx.industry.create({
            data: {
                code: (0, slug_1.slugify)(input.code).replace(/-/g, "_"),
                name: input.name.trim(),
                description: input.description?.trim(),
                isActive: input.isActive ?? true,
                defaultFeatures: (0, json_1.toJsonValue)(input.defaultFeatures),
                defaultSettings: (0, json_1.toNullableJsonValue)(input.defaultSettings),
                customFieldDefinitions: (0, json_1.toNullableJsonValue)(input.customFieldDefinitions),
            },
        });
        if (translations.length) {
            await tx.industryTranslation.createMany({
                data: translations.map((translation) => ({
                    industryId: created.id,
                    language: translation.language,
                    name: translation.name.trim(),
                    description: translation.description?.trim() ?? null,
                })),
            });
        }
        return created;
    });
    return serializeIndustry(await getIndustryWithTranslations(industry.id), localeContext);
}
async function updateIndustry(industryId, input, localeContext) {
    const existing = await getIndustryWithTranslations(industryId);
    const translations = await (0, autoTranslate_1.enrichWithAutoTranslations)({
        baseName: input.name ?? existing.name,
        baseDescription: input.description ?? existing.description ?? undefined,
        existingTranslations: (0, translations_1.mergeTranslationsForUpdate)(existing.translations.map((translation) => ({
            language: translation.language,
            name: translation.name,
            description: translation.description ?? undefined,
        })), input.translations),
    });
    await prisma_1.prisma.$transaction(async (tx) => {
        await tx.industry.update({
            where: { id: industryId },
            data: {
                ...(input.code ? { code: (0, slug_1.slugify)(input.code).replace(/-/g, "_") } : {}),
                ...(input.name ? { name: input.name.trim() } : {}),
                ...(input.description !== undefined ? { description: input.description?.trim() || null } : {}),
                ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
                ...(input.defaultFeatures ? { defaultFeatures: (0, json_1.toJsonValue)(input.defaultFeatures) } : {}),
                ...(input.defaultSettings !== undefined ? { defaultSettings: (0, json_1.toNullableJsonValue)(input.defaultSettings) } : {}),
                ...(input.customFieldDefinitions !== undefined
                    ? { customFieldDefinitions: (0, json_1.toNullableJsonValue)(input.customFieldDefinitions) }
                    : {}),
            },
        });
        await (0, translations_1.upsertTranslations)({
            entries: translations,
            listExisting: () => tx.industryTranslation.findMany({
                where: {
                    industryId,
                },
                select: {
                    id: true,
                    language: true,
                },
            }),
            create: (translation) => tx.industryTranslation.create({
                data: {
                    industryId,
                    language: translation.language,
                    name: translation.name.trim(),
                    description: translation.description?.trim() ?? null,
                },
            }),
            update: (existing, translation) => tx.industryTranslation.update({
                where: {
                    id: existing.id,
                },
                data: {
                    name: translation.name.trim(),
                    description: translation.description?.trim() ?? null,
                },
            }),
        });
    });
    return serializeIndustry(await getIndustryWithTranslations(industryId), localeContext);
}
function serializeDriver(driver) {
    return {
        shop: driver.shopBranch
            ? { branchName: driver.shopBranch.name, shopName: driver.shopBranch.organization.name }
            : null,
        id: driver.id,
        fullName: driver.fullName,
        phone: driver.phone,
        email: driver.email,
        vehicleType: driver.vehicleType,
        vehicleNumber: driver.vehicleNumber,
        status: driver.status,
        createdAt: driver.createdAt,
        updatedAt: driver.updatedAt,
        vehiclePhotoUrl: driver.vehiclePhotoUrl,
        vehiclePlateNumber: driver.vehiclePlateNumber,
        vehiclePlateVerified: driver.vehiclePlateVerified,
        vehiclePhotoClarityOk: driver.vehiclePhotoClarityOk,
        licensePhotoUrl: driver.licensePhotoUrl,
        licenseNumber: driver.licenseNumber,
        licenseHolderName: driver.licenseHolderName,
        licenseDob: driver.licenseDob,
        licenseExpiry: driver.licenseExpiry,
        licence: (0, licence_validity_1.licenceState)(driver),
        licenseVerified: driver.licenseVerified,
        licenseMatchScore: driver.licenseMatchScore,
        onboardingVerificationStatus: driver.onboardingVerificationStatus,
        papersComplete: (0, licence_validity_1.hasAllPapers)(driver),
        // Whose turn it is while the sign-up waits: the driver's, until they send something new.
        fixing: driver.status === client_1.DriverStatus.PENDING_VERIFICATION && driver.reviewAskedAt !== null && driver.reviewAnsweredAt === null,
        reviewNote: driver.reviewNote,
        reviewAskedAt: driver.reviewAskedAt,
        reviewAnsweredAt: driver.reviewAnsweredAt,
    };
}
const plain = (text) => text?.replace(/[^a-z0-9]/gi, "").toUpperCase() ?? "";
/** What an admin should know before approving: a suspended driver who signed up again, or somebody too young. */
async function driverWarnings(drivers) {
    const others = await prisma_1.prisma.driver.findMany({ select: { id: true, fullName: true, status: true, vehicleNumber: true, licenseNumber: true } });
    return new Map(drivers.map((driver) => {
        const same = (what, words) => 
        // A few letters are a typing test, not a number plate.
        plain(driver[what]).length < 6
            ? []
            : others
                .filter((other) => other.id !== driver.id && plain(other[what]) === plain(driver[what]))
                .map((other) => `${words} as ${other.fullName}${other.status === client_1.DriverStatus.SUSPENDED ? ", who is suspended" : ""}`);
        const born = (0, licence_validity_1.isoDate)(driver.licenseDob);
        const birthday18 = born ? `${Number(born.slice(0, 4)) + 18}${born.slice(4)}` : null;
        return [
            driver.id,
            [
                ...same("licenseNumber", "Same licence number"),
                ...((0, licence_validity_1.isPedalCycle)(driver.vehicleType) ? [] : same("vehicleNumber", "Same vehicle number")),
                ...(birthday18 && birthday18 > (0, licence_validity_1.todayInIndia)() ? ["Under 18, by the licence"] : []),
            ],
        ];
    }));
}
/** Drivers who can't go online because their licence has ended. The day is stored as text. */
async function driversWithEndedLicence() {
    const drivers = await prisma_1.prisma.driver.findMany({
        where: { status: { not: client_1.DriverStatus.SUSPENDED }, licenseExpiry: { not: null } },
        select: { id: true, vehicleType: true, licenseExpiry: true },
    });
    return drivers.filter((driver) => (0, licence_validity_1.licenceState)(driver)?.ended).map((driver) => driver.id);
}
async function listPlatformDrivers(query) {
    const { page, limit, skip } = (0, pagination_1.getPagination)(query.page, query.limit);
    const where = {
        ...(query.status ? { status: query.status } : {}),
        ...(query.licence ? { id: { in: await driversWithEndedLicence() } } : {}),
        ...(query.online ? { isAvailableForAssignment: true, status: client_1.DriverStatus.VERIFIED } : {}),
        ...(query.fixing === undefined
            ? {}
            : query.fixing
                ? { reviewAskedAt: { not: null }, reviewAnsweredAt: null }
                : { OR: [{ reviewAskedAt: null }, { reviewAnsweredAt: { not: null } }] }),
        ...(query.search
            ? { AND: [{ OR: ["fullName", "phone", "email", "vehicleNumber", "licenseNumber"].map((field) => ({ [field]: { contains: query.search } })) }] }
            : {}),
        // A driver who deleted the account is only a placeholder for past deliveries.
        NOT: { phone: { startsWith: driver_account_deletion_service_1.DELETED_DRIVER_PHONE_PREFIX } },
    };
    const [items, totalItems] = await prisma_1.prisma.$transaction([
        prisma_1.prisma.driver.findMany({
            where,
            // Waiting drivers first: the status is stored as text, and PENDING_VERIFICATION sorts first.
            // `id` tie-breaker: seeded/bulk drivers share a createdAt, and offset paging over ties skips
            // or repeats rows between pages.
            orderBy: [{ status: "asc" }, { createdAt: "desc" }, { id: "asc" }],
            skip,
            take: limit,
            include: { shopBranch: { select: { name: true, organization: { select: { name: true } } } } },
        }),
        prisma_1.prisma.driver.count({ where }),
    ]);
    const [ratings, warnings] = await Promise.all([(0, driver_ratings_service_1.driverRatings)(items.map((driver) => driver.id)), driverWarnings(items)]);
    return {
        items: items.map((driver) => ({ ...serializeDriver(driver), rating: ratings.get(driver.id) ?? null, warnings: [...new Set(warnings.get(driver.id))] })),
        pagination: (0, pagination_1.buildPagination)(page, limit, totalItems),
    };
}
async function getDriverOrThrow(driverId) {
    const driver = await prisma_1.prisma.driver.findUnique({ where: { id: driverId } });
    if (!driver) {
        throw ApiError_1.ApiError.notFound("Driver not found");
    }
    return driver;
}
async function verifyPlatformDriver(actorUserId, driverId) {
    const driver = await getDriverOrThrow(driverId);
    const updated = await prisma_1.prisma.driver.update({
        where: { id: driverId },
        data: {
            status: client_1.DriverStatus.VERIFIED,
            reviewNote: null,
            reviewAskedAt: null,
            reviewAnsweredAt: null,
            // The admin looked at the photos: a reader that couldn't make them out no longer counts.
            ...(driver.vehiclePhotoUrl ? { vehiclePlateVerified: true } : {}),
            ...(driver.licensePhotoUrl && !(0, licence_validity_1.licenceState)(driver)?.ended ? { licenseVerified: true } : {}),
            ...((0, licence_validity_1.hasAllPapers)(driver) && !(0, licence_validity_1.licenceState)(driver)?.ended ? { onboardingVerificationStatus: client_1.DriverVerificationStatus.VERIFIED } : {}),
        },
    });
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        actorUserId,
        action: client_1.AuditAction.DRIVER_VERIFY,
        entityType: "Driver",
        entityId: driver.id,
        before: { status: driver.status },
        after: { status: updated.status },
        meta: { summary: `Approved driver ${driver.fullName}` },
    });
    if (driver.status !== client_1.DriverStatus.VERIFIED) {
        void (0, driver_notices_service_1.tellDriverAboutDecision)(updated, driver.status === client_1.DriverStatus.SUSPENDED ? "ACTIVE_AGAIN" : "APPROVED");
    }
    return serializeDriver(updated);
}
/** An admin looked at the licence and types until when it is valid: the reader sometimes gets it wrong. */
async function setDriverLicenceDate(actorUserId, driverId, validUntil) {
    const driver = await getDriverOrThrow(driverId);
    const endsOn = (0, licence_validity_1.isoDate)(validUntil);
    if (!endsOn)
        throw ApiError_1.ApiError.badRequest("Type the day like 20/05/2031.");
    const wasEnded = (0, licence_validity_1.licenceState)(driver)?.ended ?? false;
    const valid = endsOn >= (0, licence_validity_1.todayInIndia)();
    const updated = await prisma_1.prisma.driver.update({
        where: { id: driverId },
        data: {
            licenseExpiry: endsOn,
            ...(valid
                ? {
                    licenseVerified: true,
                    onboardingVerificationStatus: driver.vehiclePlateVerified ? client_1.DriverVerificationStatus.VERIFIED : client_1.DriverVerificationStatus.PENDING_VERIFICATION,
                }
                : { licenseVerified: false }),
        },
    });
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        actorUserId,
        action: client_1.AuditAction.DRIVER_LICENSE_VERIFY,
        entityType: "Driver",
        entityId: driverId,
        before: { licenseExpiry: driver.licenseExpiry },
        after: { licenseExpiry: endsOn },
    });
    if (wasEnded && valid) {
        void (0, push_notification_service_1.sendPushToDriver)(driverId, {
            title: "Your driving licence is fine",
            body: `Valid until ${(0, licence_validity_1.dayText)(endsOn)}. You can go online again.`,
            data: { type: "LICENCE_OK" },
            channelId: "order_alert",
        }).catch(() => undefined);
    }
    return serializeDriver(updated);
}
// Contract fixed by the frontend/mobile clients ahead of this endpoint existing — see
// NearCart-Inventory/frontend's `src/types/platform.ts` (`PlatformOrganizationOverview`) and
// `src/features/platform/platform.api.ts`. One row per non-deleted organization with cheap
// activity signals a SUPER_ADMIN needs to pick/triage an org, not full org detail.
async function listPlatformOrganizations() {
    const organizations = await prisma_1.prisma.organization.findMany({
        where: { deletedAt: null },
        orderBy: { createdAt: "desc" },
        select: {
            id: true,
            name: true,
            slug: true,
            status: true,
            createdAt: true,
            _count: {
                select: {
                    branches: true,
                    memberships: true,
                    salesOrders: true,
                },
            },
            salesOrders: {
                orderBy: { createdAt: "desc" },
                take: 1,
                select: { createdAt: true },
            },
        },
    });
    return organizations.map((organization) => ({
        id: organization.id,
        name: organization.name,
        slug: organization.slug,
        status: organization.status,
        createdAt: organization.createdAt.toISOString(),
        branchCount: organization._count.branches,
        memberCount: organization._count.memberships,
        salesOrderCount: organization._count.salesOrders,
        lastSalesOrderAt: organization.salesOrders[0]?.createdAt.toISOString() ?? null,
    }));
}
async function suspendPlatformDriver(actorUserId, driverId, reason) {
    const driver = await getDriverOrThrow(driverId);
    const updated = await prisma_1.prisma.driver.update({
        where: { id: driverId },
        data: { status: client_1.DriverStatus.SUSPENDED, isAvailableForAssignment: false, reviewNote: reason ?? null, reviewAskedAt: new Date(), reviewAnsweredAt: null },
    });
    // Their app is locked out from here on, so orders they haven't collected go back to dispatch.
    await (0, driver_orders_service_1.releaseDriverPrePickupOrders)(driverId);
    // Orders already in their hands can't be released: tell each shop to finish them by hand.
    await (0, driver_orders_service_1.notifyStaffOfSuspendedDriverDeliveries)(driverId);
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        actorUserId,
        action: client_1.AuditAction.DRIVER_SUSPEND,
        entityType: "Driver",
        entityId: driver.id,
        before: { status: driver.status },
        after: { status: updated.status },
        meta: { summary: `Suspended driver ${driver.fullName}`, reason },
    });
    if (driver.status !== client_1.DriverStatus.SUSPENDED)
        void (0, driver_notices_service_1.tellDriverAboutDecision)(updated, "SUSPENDED", reason);
    return serializeDriver(updated);
}
/** "Please fix this" sends the sign-up back to the driver; a refusal is final until an admin changes it. */
async function askOrRejectDriver(actorUserId, driverId, decision, reason) {
    const driver = await getDriverOrThrow(driverId);
    if (driver.status === client_1.DriverStatus.VERIFIED || driver.status === client_1.DriverStatus.SUSPENDED) {
        throw ApiError_1.ApiError.conflict("This driver is already approved. Suspend them instead, or change the details yourself.");
    }
    const asks = decision === "ASK_FIX";
    const updated = await prisma_1.prisma.driver.update({
        where: { id: driverId },
        data: {
            status: asks ? client_1.DriverStatus.PENDING_VERIFICATION : client_1.DriverStatus.REJECTED,
            reviewNote: reason,
            reviewAskedAt: new Date(),
            reviewAnsweredAt: null,
        },
    });
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        actorUserId,
        action: client_1.AuditAction.UPDATE,
        entityType: "Driver",
        entityId: driverId,
        before: { status: driver.status },
        after: { status: updated.status },
        meta: { summary: asks ? `Asked driver ${driver.fullName} to fix something` : `Turned down driver ${driver.fullName}`, reason },
    });
    void (0, driver_notices_service_1.tellDriverAboutDecision)(updated, asks ? "ASK_FIX" : "REJECTED", reason);
    return serializeDriver(updated);
}
