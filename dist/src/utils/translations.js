"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getUniqueLanguages = getUniqueLanguages;
exports.mergeTranslationsForUpdate = mergeTranslationsForUpdate;
exports.translationsAfterEdit = translationsAfterEdit;
exports.upsertTranslations = upsertTranslations;
const client_1 = require("@prisma/client");
function getUniqueLanguages(entries) {
    return Array.from(new Set(entries.map((entry) => entry.language)));
}
/**
 * Merges a partial translations update against the currently persisted translations.
 *
 * Callers building an "update" payload must not simply substitute `existingTranslations`
 * with the request's `translations` array: a caller that only sends one language (e.g.
 * `PATCH { translations: [{ language: "HI", name: "..." }] }`) is documented (see
 * MULTI_LANGUAGE_IMPLEMENTATION.md ยง4 "Only send languages you want to update") to leave
 * every other language untouched. Passing the raw partial array straight into
 * `enrichWithAutoTranslations` makes every language absent from the request look "missing",
 * which causes it to be regenerated/overwritten with the base name - silently destroying
 * any previously stored translation for languages not included in the request.
 *
 * This merges the two by language, with entries from `inputTranslations` overriding the
 * corresponding language in `existingTranslations`, and every other existing language
 * preserved as-is.
 */
function mergeTranslationsForUpdate(existingTranslations, inputTranslations) {
    if (!inputTranslations || inputTranslations.length === 0) {
        return existingTranslations;
    }
    const merged = new Map();
    for (const translation of existingTranslations) {
        merged.set(translation.language, translation);
    }
    for (const translation of inputTranslations) {
        merged.set(translation.language, translation);
    }
    return Array.from(merged.values());
}
/**
 * The translations to store after an edit.
 *
 * Customers and shop staff read the translation, not the base column, so English has to follow the
 * name and description that were just typed or a rename changes nothing on screen. The shop's own
 * English text wins only when it was retyped: forms send back the translations they loaded.
 * A description that was emptied is emptied in every language.
 */
function translationsAfterEdit(existing, input) {
    const stored = new Map(existing.translations.map((row) => [row.language, row]));
    const sent = new Map((input.translations ?? []).map((row) => [row.language, row]));
    const loaded = existing.translations.map(({ language, name, description }) => ({ language, name, ...(description ? { description } : {}) }));
    return mergeTranslationsForUpdate(loaded, input.translations).map((row) => {
        const before = stored.get(row.language);
        const given = sent.get(row.language);
        const next = { ...row };
        // Without a translator the other languages hold a copy of the English text: that follows as well.
        if (input.name?.trim() && (row.language === client_1.LanguageCode.EN || before?.name === existing.name)) {
            const retyped = given && given.name.trim() !== before?.name;
            if (!retyped && (!given || input.name.trim() !== existing.name))
                next.name = input.name.trim();
        }
        if (input.description !== undefined) {
            const text = input.description?.trim() ?? "";
            const changed = text !== (existing.description ?? "");
            const retyped = given && (given.description ?? "") !== (before?.description ?? "");
            const copied = Boolean(existing.description) && before?.description === existing.description;
            const follows = row.language === client_1.LanguageCode.EN || copied || text === "";
            if (follows && !retyped && (!given || changed))
                next.description = text || undefined;
        }
        return next;
    });
}
async function upsertTranslations(options) {
    if (options.entries.length === 0) {
        return;
    }
    const existingItems = await options.listExisting();
    const existingByLanguage = new Map(existingItems.map((item) => [item.language, item]));
    for (const entry of options.entries) {
        const existing = existingByLanguage.get(entry.language);
        if (existing) {
            await options.update(existing, entry);
            continue;
        }
        await options.create(entry);
    }
}
