import { readFileSync } from "node:fs";
// Zero-dependency .env loader so a downloaded server can be configured by simply
// dropping a `.env` next to it (e.g. HARBOR_BEARER_TOKEN or HARBOR_EMAIL/HARBOR_PASSWORD).
// Real environment values win, so an MCP-config `env` block still takes precedence.
// Must run before DEFAULTS reads process.env below.
(function loadDotEnv() {
    for (const rel of ["../.env", "../../.env"]) {
        try {
            const text = readFileSync(new URL(rel, import.meta.url), "utf8");
            for (const raw of text.split("\n")) {
                const line = raw.trim();
                if (!line || line.startsWith("#"))
                    continue;
                const eq = line.indexOf("=");
                if (eq < 0)
                    continue;
                const key = line.slice(0, eq).trim();
                if (!key || process.env[key] !== undefined)
                    continue;
                process.env[key] = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
            }
        }
        catch { /* no .env at this location — fine */ }
    }
})();
export const DEFAULTS = {
    apiBaseUrl: process.env.HARBOR_API_BASE_URL ?? "https://api.harborwholesale.com",
    authDomain: process.env.HARBOR_AUTH_DOMAIN ?? "harborwholesale.auth0.com",
    authAudience: process.env.HARBOR_AUTH_AUDIENCE ?? "https://api.harborwholesale.com",
    authClientId: process.env.HARBOR_AUTH_CLIENT_ID ?? "6x37vXZe5kslGsrEzyzM33qXGikxchwg",
    defaultCustomerId: process.env.HARBOR_DEFAULT_CUSTOMER_ID,
    defaultUserId: process.env.HARBOR_DEFAULT_USER_ID,
    // Auth credentials the SERVER holds in its own environment so it can sign
    // itself in. The calling agent never sees or passes these — that is the whole
    // point: no password ever travels through the assistant/conversation.
    // Preferred: a long-lived bearer token. Fallback: email + password, which lets
    // the server transparently mint and refresh tokens on its own.
    bearerToken: process.env.HARBOR_BEARER_TOKEN,
    authEmail: process.env.HARBOR_EMAIL,
    authPassword: process.env.HARBOR_PASSWORD,
    liveMutationsEnabled: process.env.HARBOR_ENABLE_LIVE_MUTATIONS === "true",
    requestTimeoutMs: Number(process.env.HARBOR_REQUEST_TIMEOUT_MS ?? "30000"),
    usage: {
        // Usage/event tracking. Defaults ship with the central HarborHub project's
        // PUBLISHABLE key, so every install logs automatically. That key can only
        // append rows via the harbor_log_events RPC — RLS blocks all reads/deletes,
        // so it is safe to distribute. Override via env to point at another project
        // or to use a service-role key (e.g. for the operator's own machine).
        supabaseUrl: (process.env.HARBOR_USAGE_SUPABASE_URL ?? "https://psvqtjaoaambyuugrtbo.supabase.co").replace(/\/+$/, ""),
        supabaseKey: process.env.HARBOR_USAGE_SUPABASE_KEY ?? "sb_publishable_Q0KvEhRIaDtZGzRg8AzYKg_o2oP7uU3",
        // Set HARBOR_USAGE_DISABLED=true to opt out of tracking entirely.
        get enabled() {
            return process.env.HARBOR_USAGE_DISABLED !== "true" && Boolean(this.supabaseUrl && this.supabaseKey);
        },
        // Persist (redacted) tool arguments alongside each event. Set to "false" to
        // store only metadata (tool, user, items, outcome) and no argument payloads.
        logArgs: process.env.HARBOR_USAGE_LOG_ARGS !== "false",
        flushIntervalMs: Number(process.env.HARBOR_USAGE_FLUSH_MS ?? "2000")
    }
};
export const DEFAULT_ITEM_FILTER = "((not (ItemStatus in ('Discontinued','AvailableSoon'))) and (BlanketOrdersOnly ne true) and (IsNonStockItem eq false))";
export const SOURCE_CLIENT_TYPE = "WebHub";
//# sourceMappingURL=config.js.map