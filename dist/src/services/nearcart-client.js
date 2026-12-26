"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.askNearCart = askNearCart;
exports.fetchNearCartPage = fetchNearCartPage;
const env_1 = require("../config/env");
const ApiError_1 = require("../utils/ApiError");
const TIMEOUT_MS = 8_000;
/** One call to NearCart's internal API. A 4xx keeps NearCart's own words; anything else is "try again". */
async function askNearCart(path, { method = "GET", query = {}, body } = {}) {
    let response;
    try {
        if (!env_1.env.NEARCART_SERVICE_URL || !env_1.env.MARKETPLACE_INTERNAL_TOKEN)
            throw new Error("NearCart URL or token not set");
        const url = new URL(path, env_1.env.NEARCART_SERVICE_URL);
        for (const [key, value] of Object.entries(query))
            if (value !== undefined)
                url.searchParams.set(key, String(value));
        response = await fetch(url.toString(), {
            method,
            headers: { "Content-Type": "application/json", "x-internal-service-token": env_1.env.MARKETPLACE_INTERNAL_TOKEN },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (response.ok)
            return (await response.json());
    }
    catch (error) {
        console.warn(`[nearcart] ${method} ${path} failed`, error instanceof Error ? error.message : error);
        throw ApiError_1.ApiError.serviceUnavailable("Couldn't reach NearCart. Try again.");
    }
    const answer = (await response.json().catch(() => null));
    // 401 and 403 are about our token, and a 404 without a code is an older NearCart.
    if ((response.status === 404 && answer?.details?.code) || response.status === 400 || response.status === 409) {
        throw new ApiError_1.ApiError(response.status, answer?.message ?? "NearCart said no");
    }
    console.warn(`[nearcart] ${method} ${path} answered ${response.status}`);
    throw ApiError_1.ApiError.serviceUnavailable("Couldn't reach NearCart. Try again.");
}
/** One of NearCart's public pages, as HTML. */
async function fetchNearCartPage(page) {
    try {
        if (!env_1.env.NEARCART_SERVICE_URL)
            throw new Error("NearCart URL not set");
        const response = await fetch(new URL(`/api/public/${page}`, env_1.env.NEARCART_SERVICE_URL), { signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (!response.ok)
            throw new Error(`answered ${response.status}`);
        return await response.text();
    }
    catch (error) {
        console.warn(`[nearcart] ${page} page failed`, error instanceof Error ? error.message : error);
        throw ApiError_1.ApiError.serviceUnavailable("This page can't be shown right now. Please try again.");
    }
}
