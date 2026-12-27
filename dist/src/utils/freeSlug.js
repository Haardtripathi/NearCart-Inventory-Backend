"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.slugOwnerSelect = exports.slugOwnersWhere = void 0;
exports.freeSlug = freeSlug;
const ApiError_1 = require("./ApiError");
const slug_1 = require("./slug");
const sameName = (a, b) => a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase();
/**
 * A slug nobody in the shop has yet. Two cases used to end in "already exists": names without any
 * Latin letter ("चीनी", "આટા") all became the empty slug, so a shop could save only one of them, and
 * a deleted item kept its slug, so its name could never be used again. Both now get a number.
 * Only a live item with the very same name is refused.
 */
async function freeSlug(input) {
    const base = (0, slug_1.slugify)(input.slug ?? "") || (0, slug_1.slugify)(input.name) || input.kind;
    const owners = await input.findOwners(base);
    if (owners.some((owner) => !owner.deletedAt && sameName(owner.name, input.name))) {
        throw ApiError_1.ApiError.conflict(`You already have a ${input.kind} called "${input.name.trim()}"`);
    }
    const taken = new Set(owners.map((owner) => owner.slug));
    let slug = base;
    for (let number = 2; taken.has(slug); number += 1)
        slug = `${base}-${number}`;
    return slug;
}
/** The rows `freeSlug` has to look at: the slug itself and its numbered neighbours. */
const slugOwnersWhere = (organizationId, base) => ({
    organizationId,
    OR: [{ slug: base }, { slug: { startsWith: `${base}-` } }],
});
exports.slugOwnersWhere = slugOwnersWhere;
exports.slugOwnerSelect = { slug: true, name: true, deletedAt: true };
