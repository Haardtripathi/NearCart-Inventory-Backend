"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.listingGaps = listingGaps;
exports.syncNearCartListings = syncNearCartListings;
exports.listingMissingError = listingMissingError;
const client_1 = require("@prisma/client");
const env_1 = require("../../config/env");
const prisma_1 = require("../../config/prisma");
const ApiError_1 = require("../../utils/ApiError");
const shopTitle_1 = require("../../utils/shopTitle");
/**
 * Puts a shop on NearCart without anyone setting it up by hand (owner's decision, 2026-12-19): the
 * listing waits there, hidden from customers, until the NearCart admin approves it.
 *
 * Driven by GET /shop-status, which the Partner app's Home and the website both poll, rather than
 * by sign-up: reaching Home takes a verified email, and a listing missed because NearCart was down
 * is simply sent on the next look. Later changes of the shop go the same way; NearCart asks its
 * admin first about a new name or a move.
 */
const LISTING_PATH = "/api/internal/shops/listing";
const TIMEOUT_MS = 8000;
/** What a branch still needs before NearCart can list it, in plain words. */
function listingGaps(branch, organizationPhone) {
    return [
        branch.phone ?? organizationPhone ? null : "phone number",
        branch.addressLine1 && branch.city ? null : "address",
        branch.postalCode ? null : "pincode",
        branch.latitude !== null && branch.longitude !== null ? null : "location on the map",
    ].filter((gap) => gap !== null);
}
async function syncNearCartListings(organizationId, branchFilter, existing) {
    const result = { changed: false, missing: [] };
    // One listing for the whole business covers every branch.
    if (existing.some((item) => item.inventoryBranchId === null))
        return result;
    const branches = await prisma_1.prisma.branch.findMany({
        where: {
            organizationId,
            deletedAt: null,
            isActive: true,
            type: { in: ["STORE", "DARK_STORE"] },
            organization: { status: client_1.OrganizationStatus.ACTIVE, deletedAt: null },
            ...(branchFilter ? { id: Array.isArray(branchFilter) ? { in: branchFilter } : branchFilter } : {}),
        },
        include: { organization: { select: { updatedAt: true } } },
        orderBy: { createdAt: "asc" },
    });
    const toSend = branches.filter((branch) => {
        const item = existing.find((candidate) => candidate.inventoryBranchId === branch.id);
        if (!item)
            return true;
        if (item.approvalStatus === "REJECTED")
            return false;
        // With one shop the name customers see is the business's.
        const changedAt = branch.updatedAt > branch.organization.updatedAt ? branch.updatedAt : branch.organization.updatedAt;
        if (item.listingSyncedAt !== undefined)
            return item.listingSyncedAt === null || new Date(item.listingSyncedAt) < changedAt;
        // An older NearCart leaves an approved shop as it is: sending again would never end.
        return item.approvalStatus === "PENDING" && item.updatedAt !== undefined && new Date(item.updatedAt) < branch.updatedAt;
    });
    if (toSend.length === 0)
        return result;
    const [organization, storeCount] = await Promise.all([
        prisma_1.prisma.organization.findUniqueOrThrow({
            where: { id: organizationId },
            include: {
                industryConfigs: { where: { isPrimary: true }, include: { industry: { select: { name: true } } }, take: 1 },
                memberships: {
                    where: { role: client_1.UserRole.ORG_ADMIN },
                    orderBy: { createdAt: "asc" },
                    include: { user: { select: { fullName: true, email: true } } },
                    take: 1,
                },
            },
        }),
        prisma_1.prisma.branch.count({ where: { organizationId, deletedAt: null, isActive: true, type: { in: ["STORE", "DARK_STORE"] } } }),
    ]);
    const owner = organization.memberships[0]?.user;
    const isListed = (branchId) => existing.some((item) => item.inventoryBranchId === branchId && item.approvalStatus === "APPROVED");
    const missing = new Set();
    for (const branch of toSend) {
        const phone = branch.phone ?? organization.phone;
        const gaps = listingGaps(branch, organization.phone);
        if (gaps.length > 0) {
            gaps.forEach((gap) => missing.add(gap));
            continue;
        }
        const name = storeCount <= 1 ? organization.name : (0, shopTitle_1.shopTitle)({ name: branch.name, organization });
        const response = await fetch(new URL(LISTING_PATH, env_1.env.NEARCART_SERVICE_URL).toString(), {
            method: "PUT",
            headers: {
                "Content-Type": "application/json",
                "x-internal-service-token": env_1.env.MARKETPLACE_INTERNAL_TOKEN ?? "",
            },
            body: JSON.stringify({
                organizationId,
                branchId: branch.id,
                businessName: organization.legalName ?? organization.name,
                ownerName: owner?.fullName ?? organization.name,
                name,
                category: organization.industryConfigs[0]?.industry.name ?? "General store",
                phone,
                email: branch.email ?? organization.email ?? owner?.email ?? null,
                addressLine1: branch.addressLine1,
                addressLine2: branch.addressLine2,
                city: branch.city,
                pincode: branch.postalCode,
                latitude: branch.latitude,
                longitude: branch.longitude,
                // Customers of a listed shop keep the old photo while the new one is too blurry.
                logoImageUrl: isListed(branch.id) && branch.shopPhotoClarityOk === false ? null : branch.shopPhotoUrl,
                fssaiNumber: branch.fssaiNumber,
                gstin: branch.gstin,
            }),
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!response.ok) {
            throw new Error(`NearCart returned ${response.status} for the listing of branch ${branch.id}`);
        }
        result.changed = true;
    }
    result.missing = [...missing];
    return result;
}
function listingMissingError(missing) {
    const list = missing.length > 1 ? `${missing.slice(0, -1).join(", ")} and ${missing.at(-1)}` : missing[0];
    return ApiError_1.ApiError.notFound(`Add your shop's ${list} to get listed on NearCart.`);
}
