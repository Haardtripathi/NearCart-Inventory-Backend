"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.errorMiddleware = void 0;
const zod_1 = require("zod");
const ApiError_1 = require("../utils/ApiError");
const prismaErrors_1 = require("../utils/prismaErrors");
/**
 * `error.meta` on a constraint-violation `PrismaClientKnownRequestError` is safe/minimal under
 * Prisma's native connectors (e.g. `{ target: ["organizationId", "slug"] }`), but under the
 * libSQL/Turso driver adapter it instead carries a `driverAdapterError` blob with the raw SQL
 * error text (table/column names, full constraint message) — verified live. That's fine to log
 * server-side but should never go to the client regardless of environment (unlike the generic
 * 500 branch below, which never sends its raw message). Keep only
 * the one genuinely useful, safe field (`modelName`) for callers to act on.
 */
function sanitizeConstraintMeta(meta) {
    if (meta && typeof meta === "object" && "modelName" in meta && !("driverAdapterError" in meta)) {
        // Native-connector shape (no adapter wrapper) — already safe to pass through as-is.
        return meta;
    }
    if (meta && typeof meta === "object" && "modelName" in meta) {
        return { modelName: meta.modelName };
    }
    return [];
}
/**
 * One readable sentence for a failed validation: the first problem, in the schema's own words when
 * it has any ("City is required"), else naming the field — never just "Validation failed",
 * which is what people saw on screen.
 */
function describeValidationError(error) {
    const issue = error.issues[0];
    if (!issue)
        return "Please check the details and try again.";
    if (!/^(invalid|too (big|small)|expected|unrecognized|required|string must|number must|array must)/i.test(issue.message)) {
        return issue.message;
    }
    const field = issue.path.filter((part) => typeof part === "string").pop();
    if (!field)
        return "Please check the details and try again.";
    const label = String(field).replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
    return `Please check the ${label}.`;
}
const errorMiddleware = (error, _req, res, _next) => {
    if (error instanceof ApiError_1.ApiError) {
        return res.status(error.statusCode).json({
            success: false,
            message: error.message,
            errors: error.errors ?? [],
        });
    }
    if (error instanceof zod_1.ZodError) {
        return res.status(400).json({
            success: false,
            message: describeValidationError(error),
            errors: error.flatten().fieldErrors,
        });
    }
    // A request body that is cut off or too big (express.json) is the sender's problem, not a crash.
    if (error?.type === "entity.parse.failed" || error?.type === "entity.too.large") {
        const tooLarge = error.type === "entity.too.large";
        return res.status(tooLarge ? 413 : 400).json({
            success: false,
            message: tooLarge ? "That is too much to send at once." : "The request could not be read. Please try again.",
            errors: [],
        });
    }
    // See utils/prismaErrors.ts: the libSQL/Turso driver adapter doesn't map raw SQLite
    // constraint violations to the standard P2002/P2003 codes, and on the live database does not
    // even wrap them in a Prisma error class.
    if ((0, prismaErrors_1.isUniqueConstraintError)(error)) {
        console.warn("[errorMiddleware] Unique constraint violation", error.meta ?? error.message);
        return res.status(409).json({
            success: false,
            message: "This already exists. Please use another name or number.",
            errors: sanitizeConstraintMeta(error.meta),
        });
    }
    if ((0, prismaErrors_1.isForeignKeyConstraintError)(error)) {
        console.warn("[errorMiddleware] Foreign key constraint violation", error.meta ?? error.message);
        return res.status(409).json({
            success: false,
            message: "This action references a related record that doesn't exist or is still in use elsewhere",
            errors: sanitizeConstraintMeta(error.meta),
        });
    }
    if ((0, prismaErrors_1.isRecordNotFoundError)(error)) {
        return res.status(404).json({
            success: false,
            message: "Requested resource was not found",
            errors: [],
        });
    }
    // Unlike the branches above (known, expected error shapes), reaching here means something
    // genuinely unanticipated blew up mid-request. Previously this branch logged nothing at all,
    // so a real 500 was a silent black hole server-side — confirmed live during the 2026-08-09
    // regression sweep: the browser saw several real 500s from concurrent request load, but
    // nothing appeared anywhere in the server log to investigate. Always log stack traces
    // server-side (never sent to the client either way) so this stops being invisible.
    console.error("[errorMiddleware] Unhandled error", error);
    return res.status(500).json({
        success: false,
        message: "Internal server error",
        // Never the raw message, whatever NODE_ENV says: the live server runs as `development`.
        errors: [],
    });
};
exports.errorMiddleware = errorMiddleware;
