import { ApiError } from "./ApiError";
import { slugify } from "./slug";

interface SlugOwner {
  slug: string;
  name: string;
  deletedAt: Date | null;
}

const sameName = (a: string, b: string) => a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase();

/**
 * A slug nobody in the shop has yet. Two cases used to end in "already exists": names without any
 * Latin letter ("चीनी", "આટા") all became the empty slug, so a shop could save only one of them, and
 * a deleted item kept its slug, so its name could never be used again. Both now get a number.
 * Only a live item with the very same name is refused.
 */
export async function freeSlug(input: {
  kind: "product" | "category" | "brand";
  name: string;
  slug?: string;
  findOwners: (base: string) => Promise<SlugOwner[]>;
}): Promise<string> {
  const base = slugify(input.slug ?? "") || slugify(input.name) || input.kind;
  const owners = await input.findOwners(base);

  if (owners.some((owner) => !owner.deletedAt && sameName(owner.name, input.name))) {
    throw ApiError.conflict(`You already have a ${input.kind} called "${input.name.trim()}"`);
  }

  const taken = new Set(owners.map((owner) => owner.slug));
  let slug = base;
  for (let number = 2; taken.has(slug); number += 1) slug = `${base}-${number}`;
  return slug;
}

/** The rows `freeSlug` has to look at: the slug itself and its numbered neighbours. */
export const slugOwnersWhere = (organizationId: string, base: string) => ({
  organizationId,
  OR: [{ slug: base }, { slug: { startsWith: `${base}-` } }],
});

export const slugOwnerSelect = { slug: true, name: true, deletedAt: true } as const;
