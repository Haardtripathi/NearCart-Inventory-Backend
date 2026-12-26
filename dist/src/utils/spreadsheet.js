"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.readSpreadsheet = readSpreadsheet;
const node_zlib_1 = require("node:zlib");
const ApiError_1 = require("./ApiError");
const MAX_UNPACKED_BYTES = 60 * 1024 * 1024;
const MAX_COLUMNS = 60;
const UNREADABLE = "We can't read this file. Save it as Excel (.xlsx) or CSV and try again.";
/**
 * The rows of an Excel (.xlsx) or CSV file. Only what a price list needs: the first sheet with
 * something in it, no formulas (their last result counts), no dates.
 */
function readSpreadsheet(file, maxRows) {
    if (file.length === 0)
        throw ApiError_1.ApiError.badRequest("This file is empty.");
    if (file.readUInt32BE(0) === 0x504b0304)
        return readXlsx(file, maxRows);
    if (file.length > 4 && file.readUInt32BE(0) === 0xd0cf11e0) {
        throw ApiError_1.ApiError.badRequest("This is an old Excel file (.xls) or has a password. Open it, save it as Excel (.xlsx) or CSV, and try again.");
    }
    const text = decodeText(file);
    // Billing programs name a web page ".xls"; a PDF or photo is not a list either.
    if (/^\s*(<|%PDF)/.test(text) || text.includes("\u0000"))
        throw ApiError_1.ApiError.badRequest(UNREADABLE);
    return readCsv(text, maxRows);
}
// ---------------------------------------------------------------- CSV
function decodeText(file) {
    if (file[0] === 0xff && file[1] === 0xfe)
        return new TextDecoder("utf-16le").decode(file);
    if (file[0] === 0xfe && file[1] === 0xff)
        return new TextDecoder("utf-16be").decode(file);
    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(file);
    }
    catch {
        return new TextDecoder("windows-1252").decode(file);
    }
}
function readCsv(text, maxRows) {
    const separator = findSeparator(text);
    const rows = [];
    let row = [];
    let cell = "";
    let quoted = false;
    const endCell = () => {
        if (row.length < MAX_COLUMNS)
            row.push(cell.trim());
        cell = "";
    };
    const endRow = () => {
        endCell();
        rows.push(row.some(Boolean) ? row : []);
        row = [];
    };
    for (let i = 0; i < text.length && rows.length < maxRows; i += 1) {
        const char = text[i];
        if (quoted) {
            if (char !== '"')
                cell += char;
            else if (text[i + 1] === '"') {
                cell += '"';
                i += 1;
            }
            else
                quoted = false;
        }
        else if (char === '"' && cell.trim() === "") {
            cell = "";
            quoted = true;
        }
        else if (char === separator)
            endCell();
        else if (char === "\n" || char === "\r") {
            if (char === "\r" && text[i + 1] === "\n")
                i += 1;
            endRow();
        }
        else
            cell += char;
    }
    if (rows.length < maxRows && (cell || row.length > 0))
        endRow();
    return rows;
}
/** The one that splits the first lines most often. */
function findSeparator(text) {
    const start = text.split(/\r?\n|\r/, 10).join("\n").replace(/"[^"]*"/g, "");
    const count = (separator) => start.split(separator).length;
    return [",", ";", "\t", "|"].reduce((best, candidate) => (count(candidate) > count(best) ? candidate : best));
}
// ---------------------------------------------------------------- Excel: a zip of XML files
function unzip(file) {
    let end = file.length - 22;
    while (end >= 0 && file.readUInt32LE(end) !== 0x06054b50)
        end -= 1;
    if (end < 0)
        throw new Error("no zip directory");
    const files = new Map();
    let left = MAX_UNPACKED_BYTES;
    let at = file.readUInt32LE(end + 16);
    for (let n = file.readUInt16LE(end + 10); n > 0; n -= 1) {
        if (file.readUInt32LE(at) !== 0x02014b50)
            throw new Error("bad zip directory");
        const method = file.readUInt16LE(at + 10);
        const packedSize = file.readUInt32LE(at + 20);
        const nameLength = file.readUInt16LE(at + 28);
        const name = file.toString("utf8", at + 46, at + 46 + nameLength).replace(/\\/g, "/").replace(/^\//, "");
        const local = file.readUInt32LE(at + 42);
        files.set(name, () => {
            const from = local + 30 + file.readUInt16LE(local + 26) + file.readUInt16LE(local + 28);
            const packed = file.subarray(from, from + packedSize);
            // The limit stops a small file that unpacks to gigabytes.
            const data = method === 0 ? packed : (0, node_zlib_1.inflateRawSync)(packed, { maxOutputLength: Math.max(left, 1) });
            left -= data.length;
            return data.toString("utf8");
        });
        at += 46 + nameLength + file.readUInt16LE(at + 30) + file.readUInt16LE(at + 32);
    }
    return files;
}
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescapeXml = (text) => text.replace(/&(#x?[0-9a-f]+|\w+);/gi, (whole, name) => {
    if (name[0] !== "#")
        return ENTITIES[name] ?? whole;
    const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
});
const attribute = (tag, name) => new RegExp(`(?:^|\\s)${name}\\s*=\\s*["']([^"']*)["']`).exec(tag)?.[1];
/** Every `<name …>…</name>` or `<name …/>`, whatever prefix the program that wrote it uses. */
function* elements(xml, name) {
    const open = new RegExp(`<((?:\\w+:)?${name})((?:\\s[^>]*?)?)(/?)>`, "g");
    for (let found = open.exec(xml); found; found = open.exec(xml)) {
        if (found[3]) {
            yield { tag: found[2], inner: "" };
            continue;
        }
        const close = xml.indexOf(`</${found[1]}>`, open.lastIndex);
        if (close < 0)
            return;
        yield { tag: found[2], inner: xml.slice(open.lastIndex, close) };
        open.lastIndex = close;
    }
}
/** All `<t>` pieces together, without the small reading help Japanese files carry. */
const textOf = (xml) => [...elements(xml.replace(/<(\w+:)?rPh[\s>][\s\S]*?<\/(\w+:)?rPh>/g, ""), "t")].map((piece) => unescapeXml(piece.inner)).join("");
function columnNumber(reference, fallback) {
    const letters = /^[A-Z]+/.exec(reference ?? "")?.[0];
    return letters ? [...letters].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0) - 1 : fallback;
}
/** Excel keeps 45.1 as 45.1 but may write 8901063010031 as 8.901063010031E12. */
function plainNumber(value) {
    const number = Number(value);
    if (value.trim() === "" || !Number.isFinite(number))
        return value;
    return Number.isInteger(number) && Math.abs(number) < 1e21 ? number.toFixed(0) : String(Number(number.toPrecision(12)));
}
function readXlsx(file, maxRows) {
    try {
        const files = unzip(file);
        const workbook = files.get("xl/workbook.xml")?.();
        if (!workbook)
            throw new Error("no workbook");
        const targets = new Map([...elements(files.get("xl/_rels/workbook.xml.rels")?.() ?? "", "Relationship")].map(({ tag }) => [attribute(tag, "Id"), attribute(tag, "Target") ?? ""]));
        const shared = [...elements(files.get("xl/sharedStrings.xml")?.() ?? "", "si")].map((entry) => textOf(entry.inner));
        for (const { tag } of elements(workbook, "sheet")) {
            if (/hidden/i.test(attribute(tag, "state") ?? ""))
                continue;
            const target = targets.get(attribute(tag, "\\w+:id")) ?? "";
            const sheet = files.get(target.startsWith("/") ? target.slice(1) : `xl/${target}`)?.();
            const rows = [];
            for (const { tag: rowTag, inner } of sheet ? elements(sheet, "row") : []) {
                const index = Math.max(Number(attribute(rowTag, "r")) - 1 || 0, rows.length);
                if (index >= maxRows)
                    break;
                const row = [];
                let column = -1;
                for (const cell of elements(inner, "c")) {
                    column = columnNumber(attribute(cell.tag, "r"), column + 1);
                    if (column >= MAX_COLUMNS)
                        break;
                    const type = attribute(cell.tag, "t");
                    const value = unescapeXml([...elements(cell.inner, "v")][0]?.inner ?? "");
                    const text = type === "s" ? (shared[Number(value)] ?? "") : type === "inlineStr" ? textOf(cell.inner) : type === "e" ? "" : type === "str" ? value : plainNumber(value);
                    row[column] = text.trim();
                }
                const filled = Array.from(row, (text) => text ?? "");
                if (!filled.some(Boolean))
                    continue;
                while (rows.length < index)
                    rows.push([]);
                rows.push(filled);
            }
            if (rows.length > 0)
                return rows;
        }
    }
    catch (error) {
        console.warn("[spreadsheet] could not read an Excel file:", error instanceof Error ? error.message : error);
        throw ApiError_1.ApiError.badRequest(UNREADABLE);
    }
    throw ApiError_1.ApiError.badRequest("There is nothing in this file.");
}
