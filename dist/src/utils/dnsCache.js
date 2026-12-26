"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.cachedLookup = cachedLookup;
exports.installDnsCache = installDnsCache;
const node_dns_1 = __importDefault(require("node:dns"));
const node_net_1 = require("node:net");
const FRESH_MS = 60_000;
const USABLE_MS = 60 * 60_000;
const ASK_AGAIN_MS = 1_000;
/**
 * About 1 in 25 name lookups on the live server gets no answer and is only repeated by the system
 * after 5 seconds. That is as long as a database transaction may take, so orders and logins failed
 * with a 500. Known addresses are reused (and renewed in the background), and a question without
 * an answer is asked again after one second.
 */
function cachedLookup(lookup, now = Date.now) {
    const known = new Map();
    const asking = new Map();
    const ask = (key, hostname, options) => {
        const running = asking.get(key);
        if (running)
            return running;
        const question = new Promise((resolve, reject) => {
            let open = 1;
            const once = () => lookup(hostname, options, (error, address, family) => {
                open -= 1;
                if (!error) {
                    clearTimeout(again);
                    known.set(key, { address, family, at: now() });
                    resolve({ address, family });
                }
                else if (open === 0) {
                    clearTimeout(again);
                    reject(error);
                }
            });
            const again = setTimeout(() => {
                open += 1;
                once();
            }, ASK_AGAIN_MS);
            once();
        }).finally(() => asking.delete(key));
        asking.set(key, question);
        return question;
    };
    return (hostname, given, done) => {
        const callback = (typeof given === "function" ? given : done);
        const options = typeof given === "number" ? { family: given } : typeof given === "object" && given ? given : {};
        if (!hostname || hostname === "localhost" || (0, node_net_1.isIP)(hostname))
            return lookup(hostname, options, callback);
        const key = JSON.stringify([hostname, options.family, options.all, options.hints, options.order, options.verbatim]);
        const answer = known.get(key);
        const age = answer ? now() - answer.at : Infinity;
        if (age >= FRESH_MS) {
            const question = ask(key, hostname, options);
            if (age >= USABLE_MS) {
                question.then(({ address, family }) => callback(null, address, family), (error) => callback(error, options.all ? [] : ""));
                return;
            }
            question.catch(() => undefined);
        }
        // Node expects the answer later, never during the call.
        process.nextTick(callback, null, answer.address, answer.family);
    };
}
/** Every outgoing connection of this process goes through the cache from here on. */
function installDnsCache() {
    node_dns_1.default.lookup = Object.assign(cachedLookup(node_dns_1.default.lookup.bind(node_dns_1.default)), { __promisify__: node_dns_1.default.promises.lookup });
}
