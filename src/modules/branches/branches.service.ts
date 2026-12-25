import { SalesOrderStatus } from "@prisma/client";

import { prisma } from "../../config/prisma";
import { ApiError } from "../../utils/ApiError";
import { generateUniqueBranchCode } from "../../utils/branchCode";
import {
  listEntityFieldTranslations,
  resolveEntityFieldValue,
  syncEntityFieldTranslations,
} from "../../utils/entityFieldTranslations";
import type { LocaleContext } from "../../utils/localization";
import { serializeLocalizedEntity } from "../../utils/localization";
import { buildPagination, getPagination } from "../../utils/pagination";

function serializeBranch<TBranch extends { id: string; name: string }>(
  branch: TBranch,
  localeContext: LocaleContext,
  translations: Array<{ fieldKey: string; language: import("@prisma/client").LanguageCode; value: string }> = [],
) {
  return {
    ...serializeLocalizedEntity(branch, localeContext),
    displayName: resolveEntityFieldValue(branch.name, translations, "name", localeContext) ?? branch.name,
  };
}

export async function listBranches(
  organizationId: string,
  query: {
    page: number;
    limit: number;
    search?: string;
    isActive?: boolean;
    // Set by the controller for a branch-scoped (SELECTED) caller — see
    // utils/branchAccess.ts. A branch's own `id` is what's restricted here, since branches
    // have no separate `branchId` foreign key the way sales orders/purchases/etc. do.
    accessibleBranchIds?: string[];
  },
  localeContext: LocaleContext,
) {
  const { page, limit, skip } = getPagination(query.page, query.limit);
  const where = {
    organizationId,
    deletedAt: null,
    ...(query.accessibleBranchIds ? { id: { in: query.accessibleBranchIds } } : {}),
    ...(query.isActive !== undefined ? { isActive: query.isActive } : {}),
    ...(query.search
      ? {
          OR: [
            { name: { contains: query.search } },
            { code: { contains: query.search } },
          ],
        }
      : {}),
  };

  const [items, totalItems] = await prisma.$transaction([
    prisma.branch.findMany({
      where,
      orderBy: {
        createdAt: "desc",
      },
      skip,
      take: limit,
    }),
    prisma.branch.count({ where }),
  ]);

  const translations = await listEntityFieldTranslations(
    "Branch",
    items.map((branch) => branch.id),
    ["name"],
  );
  const translationsByEntityId = new Map<string, typeof translations>();

  for (const translation of translations) {
    const bucket = translationsByEntityId.get(translation.entityId) ?? [];
    bucket.push(translation);
    translationsByEntityId.set(translation.entityId, bucket);
  }

  return {
    items: items.map((branch) => serializeBranch(branch, localeContext, translationsByEntityId.get(branch.id) ?? [])),
    pagination: buildPagination(page, limit, totalItems),
  };
}

export async function createBranch(organizationId: string, input: {
  code?: string; // Optional - auto-generated if not provided
  name: string;
  type: "STORE" | "WAREHOUSE" | "DARK_STORE";
  phone?: string;
  email?: string;
  addressLine1?: string;
  addressLine2?: string;
  city?: string;
  state?: string;
  country?: string;
  postalCode?: string;
  latitude?: number | null;
  longitude?: number | null;
  isActive?: boolean;
  ownDriverPaysAtPickup?: boolean;
  upiId?: string | null;
  fssaiNumber?: string | null;
  gstin?: string | null;
}, localeContext: LocaleContext) {
  // Generate code if not provided
  let code = input.code?.trim();
  
  if (!code) {
    code = await generateUniqueBranchCode(async (candidateCode) => {
      const existing = await prisma.branch.findFirst({
        where: {
          organizationId,
          code: candidateCode,
          deletedAt: null,
        },
      });
      return !!existing;
    });
  }

  const branch = await prisma.branch.create({
    data: {
      organizationId,
      code,
      name: input.name.trim(),
      type: input.type,
      phone: input.phone ?? null,
      email: input.email ?? null,
      addressLine1: input.addressLine1 ?? null,
      addressLine2: input.addressLine2 ?? null,
      city: input.city ?? null,
      state: input.state ?? null,
      country: input.country ?? null,
      postalCode: input.postalCode ?? null,
      latitude: input.latitude ?? null,
      longitude: input.longitude ?? null,
      isActive: input.isActive ?? true,
      ownDriverPaysAtPickup: input.ownDriverPaysAtPickup,
      upiId: input.upiId ?? null,
      fssaiNumber: input.fssaiNumber ?? null,
      gstin: input.gstin ?? null,
    },
  });

  await syncEntityFieldTranslations(prisma, {
    organizationId,
    entityType: "Branch",
    entityId: branch.id,
    fields: [
      { fieldKey: "name", value: input.name },
      { fieldKey: "addressLine1", value: input.addressLine1 },
      { fieldKey: "addressLine2", value: input.addressLine2 },
      { fieldKey: "city", value: input.city },
      { fieldKey: "state", value: input.state },
      { fieldKey: "country", value: input.country },
    ],
  });

  return serializeBranch(branch, localeContext);
}

async function getBranchRecordById(organizationId: string, branchId: string) {
  const branch = await prisma.branch.findFirst({
    where: {
      id: branchId,
      organizationId,
      deletedAt: null,
    },
  });

  if (!branch) {
    throw ApiError.notFound("Branch not found");
  }

  return branch;
}

export async function getBranchById(organizationId: string, branchId: string, localeContext: LocaleContext) {
  const branch = await getBranchRecordById(organizationId, branchId);
  const translations = await listEntityFieldTranslations("Branch", [branch.id], ["name"]);
  return serializeBranch(branch, localeContext, translations);
}

export async function updateBranch(
  organizationId: string,
  branchId: string,
  input: Partial<{
    code: string;
    name: string;
    type: "STORE" | "WAREHOUSE" | "DARK_STORE";
    phone: string;
    email: string;
    addressLine1: string;
    addressLine2: string;
    city: string;
    state: string;
    country: string;
    postalCode: string;
    latitude: number | null;
    longitude: number | null;
    isActive: boolean;
    ownDriverPaysAtPickup: boolean;
    upiId: string | null;
    fssaiNumber: string | null;
    gstin: string | null;
  }>,
  localeContext: LocaleContext,
) {
  await getBranchRecordById(organizationId, branchId);

  const branch = await prisma.branch.update({
    where: { id: branchId },
    data: {
      ...(input.code ? { code: input.code.trim() } : {}),
      ...(input.name ? { name: input.name.trim() } : {}),
      ...(input.type ? { type: input.type } : {}),
      ...(input.phone !== undefined ? { phone: input.phone || null } : {}),
      ...(input.email !== undefined ? { email: input.email || null } : {}),
      ...(input.addressLine1 !== undefined ? { addressLine1: input.addressLine1 || null } : {}),
      ...(input.addressLine2 !== undefined ? { addressLine2: input.addressLine2 || null } : {}),
      ...(input.city !== undefined ? { city: input.city || null } : {}),
      ...(input.state !== undefined ? { state: input.state || null } : {}),
      ...(input.country !== undefined ? { country: input.country || null } : {}),
      ...(input.postalCode !== undefined ? { postalCode: input.postalCode || null } : {}),
      ...(input.latitude !== undefined ? { latitude: input.latitude } : {}),
      ...(input.longitude !== undefined ? { longitude: input.longitude } : {}),
      ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      ...(input.ownDriverPaysAtPickup !== undefined ? { ownDriverPaysAtPickup: input.ownDriverPaysAtPickup } : {}),
      ...(input.upiId !== undefined ? { upiId: input.upiId } : {}),
      ...(input.fssaiNumber !== undefined ? { fssaiNumber: input.fssaiNumber } : {}),
      ...(input.gstin !== undefined ? { gstin: input.gstin } : {}),
    },
  });

  await syncEntityFieldTranslations(prisma, {
    organizationId,
    entityType: "Branch",
    entityId: branch.id,
    fields: [
      { fieldKey: "name", value: input.name ?? branch.name },
      { fieldKey: "addressLine1", value: input.addressLine1 ?? branch.addressLine1 },
      { fieldKey: "addressLine2", value: input.addressLine2 ?? branch.addressLine2 },
      { fieldKey: "city", value: input.city ?? branch.city },
      { fieldKey: "state", value: input.state ?? branch.state },
      { fieldKey: "country", value: input.country ?? branch.country },
    ],
  });

  return serializeBranch(branch, localeContext);
}

export async function deleteBranch(organizationId: string, branchId: string) {
  await getBranchRecordById(organizationId, branchId);

  // Every order action needs the branch, so deleting it would leave these orders impossible to
  // finish or cancel, with the customer still waiting.
  const openOrders = await prisma.salesOrder.count({
    where: {
      organizationId,
      branchId,
      status: {
        in: [
          SalesOrderStatus.PENDING,
          SalesOrderStatus.CONFIRMED,
          SalesOrderStatus.READY,
          SalesOrderStatus.OUT_FOR_DELIVERY,
        ],
      },
    },
  });

  if (openOrders > 0) {
    throw ApiError.conflict(
      `This branch still has ${openOrders} open ${openOrders === 1 ? "order" : "orders"}. Finish or cancel ${openOrders === 1 ? "it" : "them"} first.`,
    );
  }

  return prisma.branch.update({
    where: { id: branchId },
    data: {
      isActive: false,
      deletedAt: new Date(),
    },
  });
}
