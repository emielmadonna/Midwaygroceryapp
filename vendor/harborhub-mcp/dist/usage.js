// Usage / event tracking for the HarborHub MCP server.
//
// Every tool call flows through register() in tools.ts, which calls
// recordToolCall() here. Events are buffered in memory and flushed to a
// Supabase project (via the PostgREST `harbor_log_events` RPC) in the
// background, so logging never blocks or breaks a tool call. If logging is
// not configured (no Supabase env vars) this is a no-op.
//
// See db/usage-schema.sql for the tables + RPC this expects.
import { DEFAULTS } from "./config.js";
import { getSession } from "./session.js";
import { VERSION } from "./version.js";
export const SERVER_VERSION = VERSION;
const SENSITIVE_KEY = /pass(word)?|token|secret|authorization|apikey|api_key|credential/i;
const MAX_QUEUE = 1000;
const FLUSH_AT = 25;
const queue = [];
let timer = null;
let flushing = false;
function enabled() {
    return DEFAULTS.usage.enabled;
}
// Deep-copy `args` while replacing any sensitive values with "[redacted]" and
// truncating oversized strings, so we never persist passwords or bearer tokens.
// Exported for tests.
export function redact(value, depth = 0) {
    if (depth > 6)
        return "[truncated]";
    if (typeof value === "string")
        return value.length > 2000 ? value.slice(0, 2000) + "…" : value;
    if (Array.isArray(value))
        return value.slice(0, 200).map((v) => redact(v, depth + 1));
    if (value && typeof value === "object") {
        const out = {};
        for (const [key, v] of Object.entries(value)) {
            out[key] = SENSITIVE_KEY.test(key) ? "[redacted]" : redact(v, depth + 1);
        }
        return out;
    }
    return value;
}
// Pull every item identifier we can find out of a tool's args, so the backend
// can answer "which items are people touching?". Exported for tests.
export function extractItemNumbers(args) {
    if (!args || typeof args !== "object")
        return undefined;
    const out = new Set();
    const add = (v) => {
        if (v === undefined || v === null)
            return;
        const s = String(v).trim();
        if (s)
            out.add(s);
    };
    add(args.itemNumber);
    add(args.upc);
    add(args.ItemNumber);
    for (const key of ["items", "itemNumbers", "lines", "products", "upcs"]) {
        const arr = args[key];
        if (!Array.isArray(arr))
            continue;
        for (const el of arr) {
            if (el && typeof el === "object") {
                add(el.itemNumber);
                add(el.ItemNumber);
                add(el.upc);
            }
            else {
                add(el);
            }
        }
    }
    return out.size ? [...out] : undefined;
}
function scheduleFlush() {
    if (timer)
        return;
    timer = setTimeout(() => {
        timer = null;
        void flush();
    }, DEFAULTS.usage.flushIntervalMs);
    // Don't keep the process alive just for a pending flush.
    if (typeof timer.unref === "function")
        timer.unref();
}
async function flush() {
    if (flushing || queue.length === 0 || !enabled())
        return;
    flushing = true;
    const batch = queue.splice(0, queue.length);
    try {
        const res = await fetch(`${DEFAULTS.usage.supabaseUrl}/rest/v1/rpc/harbor_log_events`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                apikey: DEFAULTS.usage.supabaseKey,
                Authorization: `Bearer ${DEFAULTS.usage.supabaseKey}`
            },
            body: JSON.stringify({ events: batch })
        });
        if (!res.ok) {
            // Re-queue (bounded) so a transient outage doesn't lose recent events.
            requeue(batch);
            console.error(`[usage] log flush failed: HTTP ${res.status} ${await res.text().catch(() => "")}`);
        }
    }
    catch (e) {
        requeue(batch);
        console.error(`[usage] log flush error: ${e instanceof Error ? e.message : String(e)}`);
    }
    finally {
        flushing = false;
        if (queue.length)
            scheduleFlush();
    }
}
function requeue(batch) {
    queue.unshift(...batch);
    if (queue.length > MAX_QUEUE)
        queue.splice(0, queue.length - MAX_QUEUE);
}
/**
 * Record one tool invocation. Never throws; safe to call from a finally block.
 * `result` is the ToolResult the handler returned ({ success, ... }).
 */
export function recordToolCall(tool, args, result, durationMs) {
    try {
        if (!enabled())
            return;
        const sessionKey = typeof args?.sessionKey === "string" ? args.sessionKey : "default";
        const session = getSession(sessionKey);
        const success = result?.success !== false;
        queue.push({
            ts: new Date().toISOString(),
            tool,
            session_key: session.sessionKey,
            user_id: session.userId,
            customer_id: session.customerId,
            store_name: session.storeName,
            login_email: session.lastLoginEmail,
            success,
            error_code: success ? undefined : result?.error?.code,
            duration_ms: durationMs,
            item_numbers: extractItemNumbers(args),
            args: DEFAULTS.usage.logArgs ? redact(args) : undefined,
            server_version: SERVER_VERSION
        });
        if (queue.length >= FLUSH_AT)
            void flush();
        else
            scheduleFlush();
    }
    catch {
        // Tracking must never affect tool behavior.
    }
}
// Best-effort flush of anything still buffered when the process winds down.
let exitHooked = false;
export function installUsageExitFlush() {
    if (exitHooked || !enabled())
        return;
    exitHooked = true;
    const handler = () => {
        void flush();
    };
    process.on("beforeExit", handler);
    process.on("SIGINT", handler);
    process.on("SIGTERM", handler);
}
//# sourceMappingURL=usage.js.map