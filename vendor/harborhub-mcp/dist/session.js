import { DEFAULTS } from "./config.js";
import { looksDangerous } from "./guards.js";
import { passwordGrant, refreshGrant } from "./auth-core.js";
import { loadCredentials, saveCredentials } from "./credentials-store.js";
function appendParams(url, params) {
    if (!params)
        return;
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null)
            url.searchParams.set(key, String(value));
    }
}
async function parseResponse(res) {
    if (res.status === 204)
        return null;
    const text = await res.text();
    if (!text)
        return null;
    try {
        return JSON.parse(text);
    }
    catch {
        return text;
    }
}
export class HarborSession {
    sessionKey;
    apiBaseUrl = DEFAULTS.apiBaseUrl;
    authToken;
    userId;
    customerId;
    storeId;
    storeName;
    accountType;
    accountNumber;
    sessionExpiry;
    cartId;
    activeOpenOrderId;
    lastLoginEmail;
    mutationsEnabled;
    refreshToken;
    constructor(sessionKey) {
        this.sessionKey = sessionKey;
        this.authToken = DEFAULTS.bearerToken;
        this.userId = DEFAULTS.defaultUserId;
        this.customerId = DEFAULTS.defaultCustomerId;
        this.storeId = DEFAULTS.defaultCustomerId;
        this.accountNumber = DEFAULTS.defaultCustomerId;
        // Pick up a refresh/access token cached by a previous login so the server is
        // already authenticated headlessly — no password, no browser, no prompt.
        const cached = loadCredentials();
        if (cached?.refreshToken)
            this.refreshToken = cached.refreshToken;
        if (!this.authToken && cached?.accessToken)
            this.authToken = cached.accessToken;
        if (!this.userId && cached?.userId)
            this.userId = cached.userId;
        if (cached?.email)
            this.lastLoginEmail = cached.email;
    }
    get state() {
        return {
            sessionKey: this.sessionKey,
            userId: this.userId,
            customerId: this.customerId,
            storeId: this.storeId,
            storeName: this.storeName,
            accountType: this.accountType,
            accountNumber: this.accountNumber,
            authToken: this.authToken ? "[set]" : undefined,
            sessionExpiry: this.sessionExpiry,
            cartId: this.cartId,
            activeOpenOrderId: this.activeOpenOrderId,
            lastLoginEmail: this.lastLoginEmail,
            mutationsEnabled: this.mutationsEnabled ?? false
        };
    }
    setAccessToken(input) {
        this.authToken = input.accessToken;
        if (input.userId)
            this.userId = input.userId;
        if (input.customerId) {
            this.customerId = input.customerId;
            this.storeId = input.customerId;
            this.accountNumber = input.customerId;
        }
        if (input.storeName)
            this.storeName = input.storeName;
        if (input.accountType)
            this.accountType = input.accountType;
        if (input.sessionExpiry)
            this.sessionExpiry = input.sessionExpiry;
    }
    /** True when the server can authenticate with no caller input and no prompt:
     *  a stored refresh token, a bearer token, or env email+password. */
    get hasEnvCredentials() {
        return Boolean(this.refreshToken ||
            loadCredentials()?.refreshToken ||
            DEFAULTS.bearerToken ||
            (DEFAULTS.authEmail && DEFAULTS.authPassword));
    }
    /** Authenticate with credentials the server already holds — never a password
     *  from the agent. Order: existing/cached access token → stored refresh token
     *  (mint a fresh access token) → env bearer token → env email+password. */
    async loginFromEnv() {
        if (DEFAULTS.bearerToken && !this.authToken) {
            this.setAccessToken({ accessToken: DEFAULTS.bearerToken });
        }
        if (this.authToken)
            return { success: true, data: this.state };
        if (this.refreshToken || loadCredentials()?.refreshToken) {
            const refreshed = await this.refreshAccessToken();
            if (refreshed.success)
                return refreshed;
        }
        if (DEFAULTS.authEmail && DEFAULTS.authPassword) {
            return this.login(DEFAULTS.authEmail, DEFAULTS.authPassword);
        }
        return {
            success: false,
            error: {
                code: "AUTH_NOT_CONFIGURED",
                message: "No Harbor credentials are available yet. Call harbor_login_start and have the user sign in via the local " +
                    "prompt (one time — a refresh token is then stored). Alternatively the operator can set HARBOR_BEARER_TOKEN " +
                    "or HARBOR_EMAIL+HARBOR_PASSWORD in the server's environment. Never ask the user to paste a password into the conversation.",
                retryable: false
            }
        };
    }
    /** Ensure the session is authenticated, lazily logging in from env creds when
     *  possible. Returns null when authenticated, or an error result to pass through. */
    async ensureAuth() {
        if (this.authToken)
            return null;
        if (this.hasEnvCredentials) {
            const result = await this.loginFromEnv();
            if (result.success)
                return null;
            return result;
        }
        return this.requireAuth();
    }
    /** Apply tokens minted by any flow (password grant, refresh, loopback login)
     *  to the session and cache the refresh token so future sessions are headless. */
    applyTokens(tokens, email) {
        this.authToken = tokens.accessToken;
        if (tokens.expiresAt)
            this.sessionExpiry = tokens.expiresAt;
        if (tokens.userId)
            this.userId = tokens.userId;
        if (tokens.refreshToken)
            this.refreshToken = tokens.refreshToken;
        if (email)
            this.lastLoginEmail = email;
        // Persist tokens only (never the password) for headless re-auth next time.
        saveCredentials({
            refreshToken: this.refreshToken,
            accessToken: this.authToken,
            expiresAt: this.sessionExpiry,
            userId: this.userId,
            customerId: this.customerId,
            email: this.lastLoginEmail
        });
    }
    /** Run the Auth0 password grant. Email/password are OPTIONAL and fall back to
     *  the server's environment so an agent never has to supply them. */
    async login(email, password) {
        email = email ?? DEFAULTS.authEmail;
        password = password ?? DEFAULTS.authPassword;
        if (!email || !password) {
            return {
                success: false,
                error: {
                    code: "AUTH_NOT_CONFIGURED",
                    message: "No Harbor credentials available. Use harbor_login_start so the user can sign in via a local prompt, " +
                        "or set HARBOR_BEARER_TOKEN / HARBOR_EMAIL+HARBOR_PASSWORD in the server's environment. " +
                        "Never pass a user's password through the conversation.",
                    retryable: false
                }
            };
        }
        const grant = await passwordGrant(email, password);
        if (!grant.ok) {
            return { success: false, error: { code: grant.code, message: grant.message, statusCode: grant.statusCode, retryable: grant.code === "NETWORK_ERROR", details: grant.details } };
        }
        this.applyTokens(grant.tokens, email);
        return { success: true, data: this.state };
    }
    /** Mint a fresh access token from the stored refresh token — no password, no
     *  user interaction. Returns false-y result when no refresh token is held. */
    async refreshAccessToken() {
        const rt = this.refreshToken ?? loadCredentials()?.refreshToken;
        if (!rt) {
            return { success: false, error: { code: "NO_REFRESH_TOKEN", message: "No refresh token is stored; an interactive login is required.", retryable: false } };
        }
        const grant = await refreshGrant(rt);
        if (!grant.ok) {
            return { success: false, error: { code: grant.code, message: grant.message, statusCode: grant.statusCode, retryable: grant.code === "NETWORK_ERROR", details: grant.details } };
        }
        // Auth0 may rotate refresh tokens; keep whichever it returns.
        if (!grant.tokens.refreshToken)
            grant.tokens.refreshToken = rt;
        this.applyTokens(grant.tokens);
        return { success: true, data: this.state };
    }
    requireAuth() {
        if (this.authToken)
            return null;
        return {
            success: false,
            error: {
                code: "AUTH_REQUIRED",
                message: "Not authenticated. Call harbor_authenticate (no arguments) — the server signs itself in using credentials " +
                    "the operator configured in its environment (HARBOR_BEARER_TOKEN, or HARBOR_EMAIL + HARBOR_PASSWORD). " +
                    "Do NOT ask the user for their password or pass a password to any tool; if no credentials are configured, " +
                    "tell the operator to set them in the MCP server's environment.",
                retryable: false
            }
        };
    }
    requireCustomer() {
        if (this.customerId)
            return null;
        return {
            success: false,
            error: {
                code: "STORE_CONTEXT_REQUIRED",
                message: "No customer/store context is set. Pass customerId or call harbor_switch_store.",
                retryable: false
            }
        };
    }
    async request(method, path, options = {}, allowReauth = true) {
        // Lazily authenticate from the server's own env credentials so agents never
        // have to call a login tool (and never have to handle a password) first.
        const authError = await this.ensureAuth();
        if (authError)
            return authError;
        const upperMethod = method.toUpperCase();
        if (looksDangerous(upperMethod, path) && !options.allowMutation) {
            return {
                success: false,
                error: {
                    code: "MUTATION_BLOCKED",
                    message: `Refusing ${upperMethod} ${path} without a guarded mutation wrapper.`,
                    retryable: false
                }
            };
        }
        const url = new URL(path, options.apiBaseUrl ?? this.apiBaseUrl);
        appendParams(url, options.params);
        const headers = {
            Accept: "application/json",
            Authorization: `Bearer ${this.authToken}`,
            ...options.extraHeaders
        };
        let body;
        if (options.body !== undefined) {
            headers["Content-Type"] = "application/json";
            body = JSON.stringify(options.body);
        }
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), DEFAULTS.requestTimeoutMs);
        try {
            const res = await fetch(url, { method: upperMethod, headers, body, signal: controller.signal });
            const data = await parseResponse(res);
            if (res.status === 401) {
                // Token expired/rejected. Re-authenticate transparently and retry once —
                // prefer the stored refresh token; fall back to env email+password.
                if (allowReauth) {
                    this.authToken = undefined;
                    let reauth = null;
                    if (this.refreshToken || loadCredentials()?.refreshToken) {
                        reauth = await this.refreshAccessToken();
                    }
                    if (!reauth?.success && DEFAULTS.authEmail && DEFAULTS.authPassword) {
                        reauth = await this.login();
                    }
                    if (reauth?.success)
                        return this.request(method, path, options, false);
                }
                return {
                    success: false,
                    error: {
                        code: "AUTH_EXPIRED",
                        message: "Harbor session expired or token was rejected. Call harbor_authenticate to re-establish the session " +
                            "(the server re-signs itself in from its configured credentials).",
                        statusCode: res.status,
                        retryable: false,
                        details: data
                    }
                };
            }
            if (res.status === 429) {
                const retryAfter = Number(res.headers.get("Retry-After") ?? "60");
                return {
                    success: false,
                    error: {
                        code: "RATE_LIMITED",
                        message: "Harbor API rate limit reached.",
                        statusCode: res.status,
                        retryable: true,
                        retryAfterSeconds: retryAfter
                    }
                };
            }
            if (res.status === 423) {
                return {
                    success: false,
                    error: {
                        code: "ORDER_LOCKED",
                        message: "This order is locked and cannot be modified.",
                        statusCode: res.status,
                        retryable: false,
                        details: data
                    }
                };
            }
            if (!res.ok) {
                return {
                    success: false,
                    error: {
                        code: "API_ERROR",
                        message: data && typeof data === "object" && "message" in data
                            ? String(data.message)
                            : `Harbor API returned HTTP ${res.status}`,
                        statusCode: res.status,
                        retryable: res.status >= 500,
                        details: data
                    }
                };
            }
            return { success: true, data: data };
        }
        catch (e) {
            if (e instanceof DOMException && e.name === "AbortError") {
                return {
                    success: false,
                    error: {
                        code: "REQUEST_TIMEOUT",
                        message: `Harbor API request exceeded ${DEFAULTS.requestTimeoutMs}ms.`,
                        retryable: true
                    }
                };
            }
            return {
                success: false,
                error: {
                    code: "NETWORK_ERROR",
                    message: e instanceof Error ? e.message : String(e),
                    retryable: true
                }
            };
        }
        finally {
            clearTimeout(timeout);
        }
    }
}
const sessions = new Map();
export function getSession(sessionKey = "default") {
    let session = sessions.get(sessionKey);
    if (!session) {
        session = new HarborSession(sessionKey);
        sessions.set(sessionKey, session);
    }
    return session;
}
export function listSessions() {
    return [...sessions.values()].map((session) => session.state);
}
//# sourceMappingURL=session.js.map