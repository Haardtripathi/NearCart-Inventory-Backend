"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.shopTitleSelect = void 0;
exports.shopTitle = shopTitle;
/**
 * The name of a shop for people outside it: drivers, customers, NearCart's team. Its branch alone
 * isn't one. Every shop that signs up in the Partner app starts with a branch called "Main shop",
 * so drivers read "Pick up from Main shop".
 */
exports.shopTitleSelect = { name: true, organization: { select: { name: true } } };
const SAYS_NOTHING = /^((main|head|first|my|our|default|new)\s*)?(shop|store|branch|outlet|office)?\s*(1|one)?$/i;
function shopTitle(branch) {
    const shop = branch.organization.name.trim();
    const place = branch.name.trim();
    if (SAYS_NOTHING.test(place))
        return shop;
    // "Gokul Dairy - Satellite" already says it all.
    return place.toLowerCase().includes(shop.split(" · ")[0].toLowerCase()) ? place : `${shop} · ${place}`;
}
