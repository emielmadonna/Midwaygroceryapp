import { z } from "zod";
import { DEFAULTS, SOURCE_CLIENT_TYPE } from "./config.js";
import { canRunMutation, mutationBlockedError } from "./guards.js";
import { getSession, listSessions } from "./session.js";
import { startLoginServer } from "./auth-server.js";
import { installUsageExitFlush, recordToolCall } from "./usage.js";
import { buildItemFilter, confirmArg, customerArg, dryRunArg, jsonContent, ok, sessionArgs, sessionFrom } from "./tool-helpers.js";
import { availabilityOf, bestValueUom, buyingOptions, buyingOptionsBrief, checkQuantity, defaultUomOf, nameForUom, parLevelOf, quantityToReach, resolveFromOptions, resolveUom, substituteOf, summarizeBuyingOptions } from "./uom.js";
const filtersSchema = z
    .object({
    authorization: z.enum(["authorized", "unauthorized", "both"]).optional(),
    orderHistory: z
        .enum([
        "all",
        "never_ordered",
        "previously_ordered",
        "last_14_days",
        "last_30_days",
        "last_90_days",
        "last_year"
    ])
        .optional(),
    itemDetails: z.array(z.enum(["new_items", "top_25"])).optional(),
    availability: z.array(z.enum(["hide_out_of_stock", "show_discontinued"])).optional(),
    itemTypes: z.array(z.enum(["RetailProduct", "StoreEquipment", "DisplayFixture"])).optional(),
    categoryIds: z.array(z.string()).optional(),
    brandIds: z.array(z.string()).optional()
})
    .optional();
const itemRefArgs = {
    itemNumber: z.string().optional(),
    upc: z.string().optional()
};
const NON_RETAIL_TERMS = [
    "display",
    "fixture",
    "rack",
    "shelf",
    "shelving",
    "sign holder",
    "label printer",
    "printer",
    "scanner",
    "stand",
    "merchandiser"
];
function getAny(source, keys) {
    for (const key of keys) {
        if (source && source[key] !== undefined && source[key] !== null)
            return source[key];
    }
    return undefined;
}
function unpackItems(data) {
    if (Array.isArray(data))
        return data;
    if (!data || typeof data !== "object")
        return [];
    for (const key of ["Items", "Value", "value", "Results", "Data"]) {
        if (Array.isArray(data[key]))
            return data[key];
    }
    return [];
}
function itemNumberOf(item) {
    const value = getAny(item, ["ItemNumber", "ItemNo", "ItemId", "ItemID", "ItemNo_", "No"]);
    return value === undefined ? undefined : String(value);
}
function descriptionOf(item) {
    const value = getAny(item, ["Description", "ItemDescription", "Name", "DisplayName"]);
    return value === undefined ? undefined : String(value);
}
function categoryOf(item) {
    const value = getAny(item, ["Category", "CategoryName", "CategoryCode", "ProductCategory", "CommodityCode"]);
    return value === undefined ? undefined : String(value);
}
function priceOf(item) {
    return getAny(item, ["Price", "UnitPrice", "BasePrice", "CustomerPrice", "NetPrice"]);
}
function lineIdOf(line) {
    return getAny(line, ["LineId", "LineID", "Id", "ID"]);
}
function normalizeCartLine(line) {
    const item = line?.Item ?? line?.ItemDetail ?? line;
    return {
        LineId: lineIdOf(line),
        ItemNumber: itemNumberOf(item) ?? itemNumberOf(line),
        Description: descriptionOf(item) ?? descriptionOf(line),
        Category: categoryOf(item) ?? categoryOf(line),
        Price: priceOf(line) ?? priceOf(item),
        Quantity: getAny(line, ["Quantity", "Qty", "OrderQuantity"]),
        UnitOfMeasure: getAny(line, ["UnitOfMeasure", "UOM", "UnitOfMeasureCode"])
    };
}
function round2(value) {
    if (value === undefined || value === null || !Number.isFinite(value))
        return undefined;
    return Math.round(value * 100) / 100;
}
function numOf(value) {
    if (value === undefined || value === null || value === "")
        return undefined;
    const parsed = typeof value === "number" ? value : Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
}
// Rich, confirmation-ready projection of one cart line: pricing math the cart
// API does not return (extended price, retail value), plus the flags a human
// needs before approving (price changed since add, on deal, needs attention,
// has a substitute on file).
function draftLineFrom(line) {
    const item = line?.Item ?? line?.ItemDetail ?? line;
    const quantity = numOf(getAny(line, ["Quantity", "Qty", "OrderQuantity"])) ?? 0;
    const netPrice = numOf(getAny(line, ["NetPrice", "UnitPrice", "Price"]));
    const regularPrice = numOf(getAny(line, ["UnitPrice", "Price"]));
    const retailUnits = numOf(getAny(line, ["RetailUnits"]));
    const srp = numOf(getAny(line, ["SuggestedRetailPrice", "SRP"]));
    const extendedPrice = netPrice !== undefined ? round2(netPrice * quantity) : undefined;
    const retailPieces = retailUnits ? quantity * retailUnits : undefined;
    const lineRetailValue = srp !== undefined && retailPieces !== undefined ? round2(srp * retailPieces) : undefined;
    const oldUnitPrice = numOf(getAny(line, ["OldUnitPrice"]));
    const priceChanged = getAny(line, ["HasPriceChanged"]) === true || (oldUnitPrice !== undefined && regularPrice !== undefined && oldUnitPrice !== regularPrice);
    const dealAmount = numOf(getAny(line, ["DealAmount"])) ?? 0;
    const onDeal = getAny(line, ["ActiveDigitalAd"]) === true || dealAmount > 0;
    const dealSavings = onDeal && dealAmount > 0 ? round2(dealAmount * quantity) : undefined;
    const authorized = getAny(line, ["Authorized", "IsAuthorized"]);
    const available = getAny(line, ["Available", "IsAvailable"]);
    const status = String(getAny(line, ["ItemStatus", "Status"]) ?? "");
    const needsAttention = authorized === false || available === false || /discontinued|availablesoon/i.test(status);
    const uomCode = getAny(line, ["UnitOfMeasureCode", "UnitOfMeasure", "UOM"]);
    return {
        lineId: lineIdOf(line),
        itemNumber: itemNumberOf(item) ?? itemNumberOf(line),
        description: descriptionOf(item) ?? descriptionOf(line),
        brand: getAny(line, ["BrandName"]),
        category: categoryOf(item) ?? categoryOf(line),
        uom: uomCode ? { code: String(uomCode), name: nameForUom(String(uomCode)), packageDescription: getAny(line, ["UnitOfMeasureDescription"]) } : undefined,
        quantity,
        unitPrice: netPrice,
        extendedPrice,
        retailPieces,
        suggestedRetail: srp,
        lineRetailValue,
        marginPercent: numOf(getAny(line, ["MarginPercent", "MarginPct"])),
        onDeal: onDeal || undefined,
        dealSavings,
        priceChanged: priceChanged || undefined,
        oldUnitPrice: priceChanged ? oldUnitPrice : undefined,
        needsAttention: needsAttention || undefined,
        substitute: substituteOf(line)
    };
}
function classifyItem(item) {
    const explicit = String(getAny(item, ["ItemType", "ProductType", "LineType"]) ?? "").toLowerCase();
    const description = `${descriptionOf(item) ?? ""} ${categoryOf(item) ?? ""}`.toLowerCase();
    if (explicit.includes("fixture") || description.includes("display fixture"))
        return "DisplayFixture";
    if (explicit.includes("equipment"))
        return "StoreEquipment";
    if (NON_RETAIL_TERMS.some((term) => description.includes(term))) {
        return description.includes("display") || description.includes("fixture") ? "DisplayFixture" : "StoreEquipment";
    }
    return "RetailProduct";
}
function annotateCatalogData(data, itemTypes = ["RetailProduct"]) {
    const items = unpackItems(data);
    if (!items.length)
        return data;
    const annotated = items.map((item) => ({
        ...item,
        ItemType: classifyItem(item),
        BuyingOptions: buyingOptionsBrief(item)
    }));
    const filtered = annotated.filter((item) => itemTypes.includes(item.ItemType));
    if (Array.isArray(data))
        return filtered;
    const key = ["Items", "Value", "value", "Results", "Data"].find((candidate) => Array.isArray(data?.[candidate]));
    return key ? { ...data, [key]: filtered, ReturnedCount: filtered.length } : data;
}
// Attach the full buying-option breakdown to each item in a product-detail
// response so agents see every way an item can be purchased, with pack sizes,
// per-UOM and per-piece pricing, and ordering rules.
function annotateProductDetail(result) {
    if (!result?.success)
        return result;
    const items = unpackItems(result.data);
    if (!items.length)
        return result;
    const annotate = (item) => {
        const options = buyingOptions(item);
        if (!options.length)
            return item;
        return { ...item, BuyingOptions: options, BuyingSummary: summarizeBuyingOptions(options) };
    };
    const data = result.data;
    if (Array.isArray(data))
        return ok(data.map(annotate));
    const key = ["Items", "Value", "value", "Results", "Data"].find((candidate) => Array.isArray(data?.[candidate]));
    return key ? ok({ ...data, [key]: data[key].map(annotate) }) : result;
}
function validationForItem(itemNumber, item) {
    if (!item)
        return { itemNumber, ok: false, code: "NotFound", message: "Item was not found in this customer's sellable catalog." };
    const itemType = classifyItem(item);
    const status = String(getAny(item, ["ItemStatus", "Status"]) ?? "").toLowerCase();
    const authorized = getAny(item, ["Authorized", "IsAuthorized"]);
    const available = getAny(item, ["Available", "InStock", "IsAvailable"]);
    const quantityOnHand = getAny(item, ["QuantityOnHand", "QtyOnHand", "AvailableQuantity"]);
    let code = "Valid";
    if (status.includes("discontinued") || status.includes("availablesoon"))
        code = "Discontinued";
    else if (authorized === false)
        code = "Unauthorized";
    else if (available === false || quantityOnHand === 0)
        code = "OutOfStock";
    else if (itemType !== "RetailProduct")
        code = itemType;
    const options = buyingOptions(item);
    const substitute = substituteOf(item);
    return {
        itemNumber,
        ok: code === "Valid",
        code,
        itemType,
        description: descriptionOf(item),
        category: categoryOf(item),
        price: priceOf(item),
        unitOfMeasure: defaultUomOf(item),
        buyingOptions: options.length ? options : undefined,
        buyingSummary: summarizeBuyingOptions(options),
        availability: availabilityOf(item),
        substitute,
        message: code === "Valid"
            ? "Item is sellable for this customer."
            : substitute
                ? `Item is ${code}. Suggested substitute: ${substitute.itemNumber}${substitute.description ? ` (${substitute.description})` : ""}.`
                : `Item is ${code}.`
    };
}
function chunk(items, size) {
    const chunks = [];
    for (let i = 0; i < items.length; i += size)
        chunks.push(items.slice(i, i + size));
    return chunks;
}
function register(server, name, description, inputSchema, handler) {
    server.registerTool(name, { title: name, description, inputSchema }, async (args) => {
        const start = Date.now();
        let result;
        try {
            result = await handler(args);
            return jsonContent(result);
        }
        finally {
            // Fire-and-forget usage tracking; never affects the tool result.
            recordToolCall(name, args, result, Date.now() - start);
        }
    });
}
function customer(session, inputCustomerId) {
    return inputCustomerId ?? session.customerId ?? session.storeId ?? "";
}
function user(session) {
    return session.userId ?? "";
}
async function getCart(session, includeCartLines = true) {
    const authError = session.requireAuth();
    if (authError)
        return authError;
    const customerId = customer(session);
    if (!customerId)
        return session.requireCustomer();
    if (!user(session)) {
        return {
            success: false,
            error: {
                code: "USER_ID_REQUIRED",
                message: "Cart endpoints require the Auth0 user id. Set it with harbor_set_access_token.",
                retryable: false
            }
        };
    }
    const res = await session.request("GET", `/api/v1.0/ShoppingCart/${encodeURIComponent(user(session))}/${customerId}`, {
        params: { includeCartLines }
    });
    if (res.success && res.data && typeof res.data === "object" && "Id" in res.data) {
        session.cartId = res.data.Id;
    }
    return res;
}
async function requireCart(session) {
    const result = await getCart(session, true);
    if (!result || !result.success)
        return { cartError: result ?? { success: false, error: { code: "CART_ERROR", message: "getCart returned null.", retryable: false } }, cartId: null };
    const cartId = result.data?.Id;
    if (!cartId)
        return { cartError: { success: false, error: { code: "CART_NOT_FOUND", message: "Could not determine cart ID.", retryable: false } }, cartId: null };
    session.cartId = cartId;
    return { cartError: null, cartId };
}
// Fetch raw Harbor item records for many item numbers, batched. Returns either
// a populated Map (keyed by item number) or a passthrough error result.
async function fetchItems(session, itemNumbers) {
    const unique = [...new Set(itemNumbers.map((id) => id.trim()).filter(Boolean))];
    const byNumber = new Map();
    for (const group of chunk(unique, 50)) {
        const filter = group.map((id) => `ItemID eq '${id.replaceAll("'", "''")}'`).join(" or ");
        const lookup = await session.request("POST", `/api/v1.0/Item/${customer(session)}/items`, {
            params: { includeNonSellableUOMs: false },
            body: { Filter: `(${filter})`, Top: group.length, Skip: 0, OrderBy: "ItemDescription asc" }
        });
        if (!lookup.success)
            return { ok: false, error: lookup };
        for (const item of unpackItems(lookup.data)) {
            const itemNo = itemNumberOf(item);
            if (itemNo)
                byNumber.set(itemNo, item);
        }
    }
    return { ok: true, byNumber };
}
async function validateItems(session, itemNumbers) {
    const unique = [...new Set(itemNumbers.map((id) => id.trim()).filter(Boolean))];
    if (!unique.length)
        return ok({ results: [] });
    const fetched = await fetchItems(session, unique);
    if (!fetched.ok)
        return fetched.error;
    return ok({ results: unique.map((itemNumber) => validationForItem(itemNumber, fetched.byNumber.get(itemNumber))) });
}
// Fetch a single raw Harbor item record by item number. Returns null in `item`
// (with success:true) when the item is not in this customer's sellable catalog.
async function lookupItem(session, itemNumber) {
    const res = await session.request("POST", `/api/v1.0/Item/${customer(session)}/items`, {
        params: { includeNonSellableUOMs: false },
        body: { Filter: `ItemID eq '${itemNumber.replaceAll("'", "''")}'`, Top: 1, OrderBy: "ItemDescription asc" }
    });
    if (!res.success)
        return res;
    return ok({ item: unpackItems(res.data)[0] ?? null });
}
// Build an agent-facing snapshot of an item: identity, availability, deal
// status, and full buying options. Used by substitute/par tools.
function itemSnapshot(item) {
    const options = buyingOptions(item);
    const best = bestValueUom(options);
    return {
        itemNumber: itemNumberOf(item),
        description: descriptionOf(item),
        category: categoryOf(item),
        availability: availabilityOf(item),
        defaultUom: defaultUomOf(item),
        bestValueUom: best?.code,
        hasDeal: options.some((option) => option.onDeal),
        buyingOptions: options,
        buyingSummary: summarizeBuyingOptions(options),
        substitute: substituteOf(item)
    };
}
// Extract a store/customer id + name from one authorized-customer record.
// The live API field names vary, so probe the common ones.
function storeSnapshot(record) {
    const id = getAny(record, ["CustomerNo", "CustomerId", "CustomerID", "BillToCustomerNo", "AccountNumber", "Id"]);
    const name = getAny(record, ["BusinessName", "CustomerName", "Name", "DisplayName"]);
    const accountType = getAny(record, ["AccountType", "CustomerType"]);
    return {
        storeId: id === undefined ? undefined : String(id),
        storeName: name === undefined ? undefined : String(name),
        accountType: accountType === undefined ? undefined : String(accountType)
    };
}
// After authentication, look up the stores this user is authorized for and, when
// there is exactly one, make it the active store. Returns a summary so a
// multi-store user knows to pick one. Never throws.
async function resolveStores(session) {
    // The odata Customer collection is scoped by the token to the customers this
    // user is authorized for (verified against the live API). No user id needed.
    const res = await session.request("GET", "/odata/v1.0/Customer", {
        params: {
            onlyHubEnabled: true,
            "$select": "CustomerNo,BusinessName,BillToCustomerNo",
            "$orderby": "BusinessName",
            "$top": 200
        }
    });
    if (!res.success) {
        return {
            availableStores: [],
            storeAutoSelected: null,
            storeGuidance: "Could not load your stores automatically. Call harbor_list_available_stores, then harbor_switch_store."
        };
    }
    const stores = unpackItems(res.data).map(storeSnapshot).filter((s) => s.storeId);
    if (stores.length === 1) {
        const only = stores[0];
        session.customerId = only.storeId;
        session.storeId = only.storeId;
        session.accountNumber = only.storeId;
        if (only.storeName)
            session.storeName = only.storeName;
        if (only.accountType)
            session.accountType = only.accountType;
        return {
            availableStores: stores,
            storeAutoSelected: only.storeId,
            storeGuidance: `Active store set to ${only.storeId}${only.storeName ? ` (${only.storeName})` : ""}.`
        };
    }
    if (stores.length === 0) {
        return {
            availableStores: [],
            storeAutoSelected: null,
            storeGuidance: "No stores are authorized for this user. Contact your Harbor administrator."
        };
    }
    // Multiple stores: do not guess. Keep any pre-set store; otherwise the user picks.
    return {
        availableStores: stores,
        storeAutoSelected: session.customerId ?? null,
        storeGuidance: session.customerId
            ? `Active store is ${session.customerId}. You have ${stores.length} stores; switch with harbor_switch_store if needed.`
            : `You have ${stores.length} stores. Call harbor_switch_store with one of the listed storeId values to choose one.`
    };
}
// In-flight interactive logins, keyed by sessionKey, between harbor_login_start
// and harbor_login_wait.
const pendingLogins = new Map();
export function registerHarborTools(server) {
    installUsageExitFlush();
    // ── Auth / Session ──────────────────────────────────────────────────────────
    register(server, "harbor_authenticate", "PREFERRED login. Signs the session in using credentials the server already holds — a stored refresh token from a " +
        "previous harbor_login_start, a HARBOR_BEARER_TOKEN, or HARBOR_EMAIL + HARBOR_PASSWORD — and auto-selects the store. " +
        "Takes NO credentials from the caller; call it with no arguments. The user's password never travels through the " +
        "assistant or the conversation. If it returns AUTH_NOT_CONFIGURED, call harbor_login_start so the user can sign in " +
        "via a local prompt (do NOT ask the user to paste a password into the chat).", {
        ...sessionArgs
    }, async (args) => {
        const session = getSession(args.sessionKey);
        const result = await session.loginFromEnv();
        if (!result.success)
            return result;
        const stores = await resolveStores(session);
        return ok({ ...session.state, ...stores });
    });
    register(server, "harbor_login_start", "Begin an interactive sign-in WITHOUT the password ever passing through the assistant. Starts a local " +
        "(127.0.0.1) login page and returns its URL. Tell the user to open that URL and enter their Harbor email + " +
        "password THERE — it posts straight to the local server, not to you. Then call harbor_login_wait to finish. " +
        "On success a refresh token is stored, so this is a one-time step; afterwards harbor_authenticate works headlessly.", {
        ...sessionArgs
    }, async (args) => {
        const key = args.sessionKey ?? "default";
        const existing = pendingLogins.get(key);
        if (existing)
            existing.close();
        const pending = await startLoginServer();
        pendingLogins.set(key, pending);
        return ok({
            loginUrl: pending.url,
            expiresInSeconds: pending.expiresInSeconds,
            instructions: "Ask the user to open this URL in a browser on this machine and sign in with their Harbor email + password. " +
                "The password goes only to the local server, never to you. Then call harbor_login_wait.",
            nextTool: "harbor_login_wait"
        });
    });
    register(server, "harbor_login_wait", "Wait for the user to complete the harbor_login_start prompt, then finish authentication and auto-select the " +
        "store. Returns the session state on success. Call this right after harbor_login_start.", {
        ...sessionArgs
    }, async (args) => {
        const key = args.sessionKey ?? "default";
        const pending = pendingLogins.get(key);
        if (!pending) {
            return { success: false, error: { code: "NO_PENDING_LOGIN", message: "No login in progress. Call harbor_login_start first.", retryable: false } };
        }
        const outcome = await pending.result;
        pendingLogins.delete(key);
        if (!outcome.ok) {
            return { success: false, error: { code: outcome.code, message: outcome.message, retryable: outcome.code === "LOGIN_TIMEOUT" } };
        }
        const session = getSession(args.sessionKey);
        session.applyTokens(outcome.tokens, outcome.email);
        const stores = await resolveStores(session);
        return ok({ ...session.state, ...stores });
    });
    register(server, "harbor_login", "ADVANCED / non-interactive use only. Runs the Auth0 password grant. Email and password are OPTIONAL and " +
        "default to the server's HARBOR_EMAIL/HARBOR_PASSWORD env vars. AGENTS: do NOT solicit a user's password to " +
        "fill these args and do NOT pass a password the user typed into chat — use harbor_authenticate instead, which " +
        "keeps credentials in the server's environment. Provide email/password here only for scripted/headless callers " +
        "that already hold their own credentials. Auto-selects the store after login.", {
        ...sessionArgs,
        email: z.string().email().optional(),
        password: z.string().optional()
    }, async (args) => {
        const session = getSession(args.sessionKey);
        const result = await session.login(args.email, args.password);
        if (!result.success)
            return result;
        const stores = await resolveStores(session);
        return ok({ ...session.state, ...stores });
    });
    register(server, "harbor_set_access_token", "Set a temporary Harbor bearer token and session context for live testing.", {
        ...sessionArgs,
        accessToken: z.string(),
        userId: z.string().optional(),
        customerId: z.string().optional(),
        storeName: z.string().optional(),
        accountType: z.string().optional(),
        sessionExpiry: z.string().optional()
    }, async (args) => {
        const session = getSession(args.sessionKey);
        session.setAccessToken(args);
        // If the caller didn't pin a store, auto-resolve it from the token's user.
        if (!args.customerId) {
            const stores = await resolveStores(session);
            return ok({ ...session.state, ...stores });
        }
        return ok(session.state);
    });
    register(server, "harbor_logout", "Clear local MCP session state. Does not call browser logout.", {
        ...sessionArgs
    }, async (args) => {
        const session = getSession(args.sessionKey);
        session.authToken = undefined;
        return ok({ loggedOut: true, sessionKey: args.sessionKey });
    });
    register(server, "harbor_get_session_info", "Return current MCP-side Harbor session state.", {
        ...sessionArgs
    }, async (args) => ok(getSession(args.sessionKey).state));
    register(server, "harbor_list_sessions", "List MCP-side Harbor session states for multi-user debugging.", {}, async () => ok(listSessions()));
    register(server, "harbor_switch_store", "Switch active customer/store context in this MCP session.", {
        ...sessionArgs,
        storeId: z.string(),
        storeName: z.string().optional(),
        accountType: z.string().optional()
    }, async (args) => {
        const session = getSession(args.sessionKey);
        session.customerId = args.storeId;
        session.storeId = args.storeId;
        session.accountNumber = args.storeId;
        if (args.storeName)
            session.storeName = args.storeName;
        if (args.accountType)
            session.accountType = args.accountType;
        return ok(session.state);
    });
    register(server, "harbor_list_available_stores", "List stores/customers available to the current user.", {
        ...sessionArgs
    }, async (args) => {
        const session = sessionFrom(args);
        const authError = session.requireAuth();
        if (authError)
            return authError;
        // The odata Customer collection is scoped by the token to this user's
        // authorized customers (the /User/.../getauthorizedcustomers endpoint 404s).
        return session.request("GET", "/odata/v1.0/Customer", {
            params: {
                onlyHubEnabled: true,
                "$select": "CustomerNo,BusinessName,BillToCustomerNo",
                "$orderby": "BusinessName",
                "$top": 200
            }
        });
    });
    register(server, "harbor_refresh_session", "Refresh session if refresh endpoint is confirmed. Currently returns session state.", {
        ...sessionArgs
    }, async (args) => ok(getSession(args.sessionKey).state));
    register(server, "harbor_set_permissions", "Enable or disable live mutations for this session. " +
        "IMPORTANT: Before calling with mutations:\"enabled\", tell the user exactly what you plan to change and get their explicit approval. " +
        "Never enable mutations speculatively or without a confirmed user request for a specific action.", {
        ...sessionArgs,
        mutations: z.enum(["enabled", "disabled"]).describe("\"enabled\" allows cart/order/list mutations for this session. \"disabled\" re-applies the safety block.")
    }, async (args) => {
        const session = getSession(args.sessionKey);
        session.mutationsEnabled = args.mutations === "enabled";
        return ok({
            mutations: session.mutationsEnabled ? "enabled" : "disabled",
            message: session.mutationsEnabled
                ? "Live mutations are now enabled for this session. Proceed carefully — changes affect real Harbor data."
                : "Live mutations are disabled. All write tools will return SANDBOX_REQUIRED."
        });
    });
    // ── Dashboard / Cart reads ──────────────────────────────────────────────────
    register(server, "harbor_get_cart", "Get current cart with full line details.", {
        ...sessionArgs,
        ...customerArg
    }, async (args) => {
        const session = sessionFrom(args);
        return getCart(session, true);
    });
    register(server, "harbor_get_cart_summary", "Get current cart summary.", {
        ...sessionArgs,
        ...customerArg
    }, async (args) => {
        const session = sessionFrom(args);
        const res = await getCart(session, true);
        if (!res?.success)
            return res;
        const cart = res.data;
        return ok({
            cartId: cart.Id,
            lineItemCount: cart.LinesInCartQuantity,
            totalPieces: cart.ItemsInCartQuantity,
            total: cart.SubTotal
        });
    });
    register(server, "harbor_list_cart_lines", "Get lightweight cart lines for fast agent audits. Returns only line id, item number, description, category, price, quantity, and UOM.", {
        ...sessionArgs,
        ...customerArg
    }, async (args) => {
        const session = sessionFrom(args);
        const res = await getCart(session, true);
        if (!res?.success)
            return res;
        const cart = res.data;
        const lines = (cart.ShoppingCartLines ?? cart.CartLines ?? cart.Lines ?? []).map(normalizeCartLine);
        return ok({
            cartId: cart.Id,
            lineCount: lines.length,
            totalPieces: cart.ItemsInCartQuantity,
            total: cart.SubTotal,
            lines
        });
    });
    register(server, "harbor_get_order_draft", "Build an itemized, priced order draft from the current cart for a human to confirm before checkout. Returns each line with extended price, retail value, and margin; cart totals (subtotal, retail value, blended margin, deal savings); and an attention list (price changes, blocked items, substitution suggestions). Read-only. Tax, fees, and delivery are determined by Harbor at checkout and are not included here.", { ...sessionArgs, ...customerArg }, async (args) => {
        const session = sessionFrom(args);
        const res = await getCart(session, true);
        if (!res?.success)
            return res;
        const cart = res.data;
        const rawLines = cart.ShoppingCartLines ?? cart.CartLines ?? cart.Lines ?? [];
        const lines = rawLines.map(draftLineFrom);
        const computedSubtotal = round2(lines.reduce((sum, l) => sum + (l.extendedPrice ?? 0), 0));
        const apiSubtotal = numOf(cart.SubTotal);
        const totalRetailValue = round2(lines.reduce((sum, l) => sum + (l.lineRetailValue ?? 0), 0));
        const totalDealSavings = round2(lines.reduce((sum, l) => sum + (l.dealSavings ?? 0), 0));
        const totalPieces = numOf(cart.ItemsInCartQuantity) ?? lines.reduce((sum, l) => sum + (l.retailPieces ?? l.quantity ?? 0), 0);
        // Blended margin = (retail value − cost) / retail value across priced lines.
        const blendedMarginPct = totalRetailValue && totalRetailValue > 0 && computedSubtotal !== undefined
            ? round2(((totalRetailValue - computedSubtotal) / totalRetailValue) * 100)
            : undefined;
        const priceChanges = lines.filter((l) => l.priceChanged).map((l) => ({ itemNumber: l.itemNumber, description: l.description, oldUnitPrice: l.oldUnitPrice, newUnitPrice: l.unitPrice }));
        const blockedLines = lines.filter((l) => l.needsAttention).map((l) => ({ itemNumber: l.itemNumber, description: l.description }));
        const substitutionSuggestions = lines
            .filter((l) => l.needsAttention && l.substitute)
            .map((l) => ({ itemNumber: l.itemNumber, substitute: l.substitute }));
        const subtotalMismatch = apiSubtotal !== undefined && computedSubtotal !== undefined && Math.abs(apiSubtotal - computedSubtotal) > 0.01;
        const dollars = (v) => (v === undefined ? "?" : `$${v.toFixed(2)}`);
        const attentionCount = priceChanges.length + blockedLines.length;
        const summary = [
            `${lines.length} line${lines.length === 1 ? "" : "s"}`,
            `${totalPieces} pcs`,
            `${dollars(apiSubtotal ?? computedSubtotal)} subtotal`,
            totalDealSavings ? `${dollars(totalDealSavings)} deal savings` : null,
            attentionCount ? `${attentionCount} need${attentionCount === 1 ? "s" : ""} attention` : null
        ].filter(Boolean).join(" · ");
        return ok({
            cartId: cart.Id,
            lines,
            totals: {
                lineCount: lines.length,
                totalPieces,
                subTotal: apiSubtotal,
                computedSubtotal,
                subtotalMismatch: subtotalMismatch || undefined,
                totalRetailValue,
                blendedMarginPct,
                totalDealSavings
            },
            attention: {
                priceChanges,
                blockedLines,
                substitutionSuggestions,
                cartPriceChangeSummary: cart.PriceChangeSummary || undefined
            },
            notes: "Tax, fees, and delivery are determined by Harbor at checkout and are not included in this draft.",
            summary
        });
    });
    register(server, "harbor_get_par_replenishment", "Suggest reorder-to-par quantities for a set of items. Source the items from an explicit list (itemNumbers), a shopping list (shoppingListId), or the current cart (fromCart:true). For each item with a par level on file, suggests the smallest order quantity that reaches par (honoring minimum order quantity and order multiples) with price and extended cost. Read-only — route accepted suggestions through harbor_add_multiple_to_cart.", {
        ...sessionArgs,
        ...customerArg,
        itemNumbers: z.array(z.string()).max(250).optional().describe("Explicit item numbers to evaluate."),
        shoppingListId: z.string().optional().describe("Pull the item set from this shopping list."),
        fromCart: z.boolean().optional().describe("Pull the item set from the current cart.")
    }, async (args) => {
        const session = sessionFrom(args);
        const sourceNumbers = new Set();
        let source = "itemNumbers";
        for (const id of args.itemNumbers ?? [])
            if (id?.trim())
                sourceNumbers.add(id.trim());
        if (args.fromCart) {
            source = "cart";
            const cartRes = await getCart(session, true);
            if (!cartRes?.success)
                return cartRes;
            const rawLines = cartRes.data.ShoppingCartLines ?? cartRes.data.CartLines ?? cartRes.data.Lines ?? [];
            for (const line of rawLines) {
                const n = itemNumberOf(line?.Item ?? line);
                if (n)
                    sourceNumbers.add(n);
            }
        }
        else if (args.shoppingListId) {
            source = "shoppingList";
            const listRes = await session.request("GET", `/api/v1.0/ShoppingList/${customer(session)}/${args.shoppingListId}/lines`, {
                params: { orderby: "SequenceNo" }
            });
            if (!listRes.success)
                return listRes;
            for (const line of unpackItems(listRes.data)) {
                const n = itemNumberOf(line);
                if (n)
                    sourceNumbers.add(n);
            }
        }
        if (!sourceNumbers.size) {
            return { success: false, error: { code: "NO_SOURCE_ITEMS", message: "Provide itemNumbers, a shoppingListId, or fromCart:true to source items for par replenishment.", retryable: false } };
        }
        const fetched = await fetchItems(session, [...sourceNumbers]);
        if (!fetched.ok)
            return fetched.error;
        const suggestions = [];
        const skipped = [];
        for (const itemNumber of sourceNumbers) {
            const item = fetched.byNumber.get(itemNumber);
            if (!item) {
                skipped.push({ itemNumber, reason: "NotFound" });
                continue;
            }
            const par = parLevelOf(item);
            if (!par) {
                skipped.push({ itemNumber, description: descriptionOf(item), reason: "NoParOnFile" });
                continue;
            }
            const suggestedQuantity = quantityToReach(par.option, par.parLevel);
            const extendedPrice = par.option.unitPrice !== undefined ? round2(par.option.unitPrice * suggestedQuantity) : undefined;
            suggestions.push({
                itemNumber,
                description: descriptionOf(item),
                availability: availabilityOf(item),
                parLevel: par.parLevel,
                unitOfMeasure: par.option.code,
                unitName: par.option.name,
                suggestedQuantity,
                unitPrice: par.option.unitPrice,
                extendedPrice,
                onDeal: par.option.onDeal || undefined
            });
        }
        const estimatedTotal = round2(suggestions.reduce((sum, s) => sum + (s.extendedPrice ?? 0), 0));
        return ok({
            source,
            evaluated: sourceNumbers.size,
            suggestedCount: suggestions.length,
            skippedCount: skipped.length,
            estimatedTotal,
            suggestions,
            skipped,
            summary: `${suggestions.length} of ${sourceNumbers.size} item(s) have a par level set; estimated reorder $${(estimatedTotal ?? 0).toFixed(2)}.`,
            notes: "Suggestions only. Quantities reach the par level honoring minimum order quantity and order multiples; add accepted items with harbor_add_multiple_to_cart."
        });
    });
    register(server, "harbor_get_dashboard", "Load dashboard data: cart, open orders, maintenance alert, deals, seasonal items.", {
        ...sessionArgs,
        ...customerArg
    }, async (args) => {
        const session = sessionFrom(args);
        const customerId = customer(session);
        const cartRes = await getCart(session, true);
        const openOrders = await session.request("POST", "/api/v1.0/OpenOrders/getorders", {
            params: { customerId },
            body: {}
        });
        const deals = await session.request("POST", `/api/v2.0/Deal/${customerId}/deals`, { body: {} });
        const seasonal = await session.request("GET", `/api/v1.0/SeasonalItems/${customerId}/items`, {
            params: { top: 10, orderby: "AddedDate desc" }
        });
        const maintenance = await session.request("GET", "/api/v1.0/Alert/maintenance/next");
        return ok({ cart: cartRes, openOrders, deals, seasonal, maintenance });
    });
    register(server, "harbor_get_account_balance", "Return account balance.", {
        ...sessionArgs,
        ...customerArg
    }, async (args) => {
        const session = sessionFrom(args);
        return session.request("GET", `/api/v1.0/Customer/${customer(session)}/balance`);
    });
    // ── Catalog / Products ──────────────────────────────────────────────────────
    register(server, "harbor_get_catalog_filters", "Get category and brand facets used by catalog filters.", {
        ...sessionArgs,
        ...customerArg
    }, async (args) => {
        const session = sessionFrom(args);
        const customerId = customer(session);
        const filter = buildItemFilter();
        const categories = await session.request("GET", `/api/v1.0/Category/${customerId}/categories`, {
            params: { filter }
        });
        const brands = await session.request("POST", `/api/v1.0/Brand/${customerId}/brands`, {
            body: { Filter: filter }
        });
        return ok({
            authorization: [
                { value: "authorized", label: "Authorized" },
                { value: "unauthorized", label: "Unauthorized" }
            ],
            orderHistory: ["all", "never_ordered", "previously_ordered", "last_14_days", "last_30_days", "last_90_days", "last_year"],
            itemDetails: ["new_items", "top_25"],
            availability: ["hide_out_of_stock", "show_discontinued"],
            itemTypes: ["RetailProduct", "StoreEquipment", "DisplayFixture"],
            harborCategories: categories,
            brands
        });
    });
    register(server, "harbor_browse_catalog", "Browse catalog items with Harbor-style filters.", {
        ...sessionArgs,
        ...customerArg,
        page: z.number().int().positive().default(1),
        pageSize: z.number().int().positive().max(100).default(24),
        sortBy: z.string().default("ItemDescription asc"),
        filters: filtersSchema
    }, async (args) => {
        const session = sessionFrom(args);
        const skip = (args.page - 1) * args.pageSize;
        const res = await session.request("POST", `/api/v1.0/Item/${customer(session)}/items`, {
            params: { includeNonSellableUOMs: false },
            body: {
                Filter: buildItemFilter(args.filters),
                Top: args.pageSize,
                Skip: skip,
                OrderBy: args.sortBy
            }
        });
        if (!res.success)
            return res;
        return ok(annotateCatalogData(res.data, args.filters?.itemTypes));
    });
    register(server, "harbor_list_harbor_categories", "List Harbor categories.", {
        ...sessionArgs,
        ...customerArg
    }, async (args) => {
        const session = sessionFrom(args);
        const filtered = await session.request("GET", `/api/v1.0/Category/${customer(session)}/categories`, {
            params: { filter: buildItemFilter() }
        });
        if (filtered.success && unpackItems(filtered.data).length)
            return filtered;
        const fallback = await session.request("GET", "/odata/v1.0/Category", {
            params: { onlyHubEnabled: true, orderby: "Description" }
        });
        if (!fallback.success)
            return filtered.success ? filtered : fallback;
        return ok({
            source: "accountIndependentFallback",
            categories: fallback.data,
            accountScopedAttempt: filtered
        });
    });
    register(server, "harbor_list_brands", "List/search brands.", {
        ...sessionArgs,
        ...customerArg,
        search: z.string().optional(),
        page: z.number().int().positive().default(1),
        pageSize: z.number().int().positive().max(5000).default(200)
    }, async (args) => {
        const session = sessionFrom(args);
        const body = { Filter: buildItemFilter(), Top: args.pageSize, Skip: (args.page - 1) * args.pageSize };
        if (args.search)
            body.SearchTerm = args.search;
        return session.request("POST", `/api/v1.0/Brand/${customer(session)}/brands`, { body });
    });
    register(server, "harbor_search_catalog", "Search catalog items with optional filters.", {
        ...sessionArgs,
        ...customerArg,
        query: z.string().min(3),
        page: z.number().int().positive().default(1),
        pageSize: z.number().int().positive().max(100).default(24),
        sortBy: z.string().optional(),
        filters: filtersSchema
    }, async (args) => {
        if (args.filters?.itemDetails?.includes("top_25")) {
            return {
                success: false,
                error: {
                    code: "SEARCH_DISABLED_BY_FILTER",
                    message: "Harbor UI disables keyword search while Top 25 filter is active.",
                    retryable: false
                }
            };
        }
        const session = sessionFrom(args);
        const res = await session.request("POST", `/api/v1.0/Search/${customer(session)}/searchcustomeritems`, {
            params: {
                top: args.pageSize,
                fields: "Items",
                allFieldsForSearch: true,
                includeNonSellableUOMs: false,
                searchTerm: args.query,
                skip: (args.page - 1) * args.pageSize
            },
            body: { ODataFilter: buildItemFilter(args.filters) }
        });
        if (!res.success)
            return res;
        return ok(annotateCatalogData(res.data, args.filters?.itemTypes));
    });
    register(server, "harbor_search_autocomplete", "Autocomplete search for items, brands, and categories.", {
        ...sessionArgs,
        ...customerArg,
        query: z.string().min(3)
    }, async (args) => {
        const session = sessionFrom(args);
        return session.request("POST", `/api/v1.0/Search/${customer(session)}/searchcustomeritems`, {
            params: {
                top: 8,
                fields: "Items",
                fields2: "Brands",
                fields3: "Categories",
                allFieldsForSearch: true,
                includeNonSellableUOMs: false,
                searchTerm: args.query,
                skip: 0
            },
            body: { ODataFilter: buildItemFilter() }
        });
    });
    register(server, "harbor_search_by_item_number", "Find one item by item number. Includes buying options (Each/Case/etc.) with pack sizes and per-unit pricing.", {
        ...sessionArgs,
        ...customerArg,
        itemNumber: z.string()
    }, async (args) => {
        const session = sessionFrom(args);
        const res = await session.request("POST", `/api/v1.0/Item/${customer(session)}/items`, {
            params: { includeNonSellableUOMs: false },
            body: { Filter: `ItemID eq '${args.itemNumber}'`, Top: 1, OrderBy: "ItemDescription asc" }
        });
        return annotateProductDetail(res);
    });
    register(server, "harbor_search_by_upc", "Find one item by UPC.", {
        ...sessionArgs,
        ...customerArg,
        upc: z.string()
    }, async (args) => {
        const session = sessionFrom(args);
        return session.request("POST", `/api/v1.0/Search/${customer(session)}/searchcustomeritems`, {
            params: {
                top: 1,
                fields: "Items",
                allFieldsForSearch: true,
                includeNonSellableUOMs: false,
                searchTerm: args.upc,
                skip: 0
            },
            body: { ODataFilter: buildItemFilter() }
        });
    });
    register(server, "harbor_get_product", "Get full product data by item number or UPC. Includes BuyingOptions: every way the item can be purchased (Each/Sales Pack/Case/Carton) with pack sizes, per-unit and per-piece pricing, SRP, margin, and ordering rules.", {
        ...sessionArgs,
        ...customerArg,
        ...itemRefArgs
    }, async (args) => {
        if (args.itemNumber) {
            const session = sessionFrom(args);
            const res = await session.request("POST", `/api/v1.0/Item/${customer(session)}/items`, {
                params: { includeNonSellableUOMs: false },
                body: { Filter: `ItemID eq '${args.itemNumber}'`, Top: 1, OrderBy: "ItemDescription asc" }
            });
            return annotateProductDetail(res);
        }
        if (args.upc) {
            const session = sessionFrom(args);
            const res = await session.request("POST", `/api/v1.0/Search/${customer(session)}/searchcustomeritems`, {
                params: {
                    top: 1,
                    fields: "Items",
                    allFieldsForSearch: true,
                    includeNonSellableUOMs: false,
                    searchTerm: args.upc,
                    skip: 0
                },
                body: { ODataFilter: buildItemFilter() }
            });
            return annotateProductDetail(res);
        }
        return {
            success: false,
            error: { code: "ITEM_REF_REQUIRED", message: "Provide itemNumber or upc.", retryable: false }
        };
    });
    register(server, "harbor_get_product_history", "Get product purchase/history data.", {
        ...sessionArgs,
        ...customerArg,
        itemNumber: z.string(),
        unitOfMeasure: z.string().optional()
    }, async (args) => {
        const session = sessionFrom(args);
        return session.request("GET", `/api/v2.0/ItemHistory/${customer(session)}/${args.itemNumber}/AdvancedHistory`, {
            params: args.unitOfMeasure ? { unitOfMeasure: args.unitOfMeasure } : undefined
        });
    });
    register(server, "harbor_get_product_info_modal", "Return product info modal data, including BuyingOptions (Each/Case/etc.) with pack sizes and pricing.", {
        ...sessionArgs,
        ...customerArg,
        itemNumber: z.string()
    }, async (args) => {
        const session = sessionFrom(args);
        const res = await session.request("POST", `/api/v1.0/Item/${customer(session)}/items`, {
            params: { includeNonSellableUOMs: false },
            body: { Filter: `ItemID eq '${args.itemNumber}'`, Top: 1, OrderBy: "ItemDescription asc" }
        });
        return annotateProductDetail(res);
    });
    register(server, "harbor_get_buying_options", "Get how an item can be purchased: each buying unit (Each/Sales Pack/Case/Carton) with pack size (retail pieces inside), per-unit price, per-piece price, suggested retail, margin, minimum order quantity, and order multiples. Optionally resolve a requested unit + quantity to confirm exactly what will be ordered (e.g. '2 cases' = how many pieces and dollars).", {
        ...sessionArgs,
        ...customerArg,
        itemNumber: z.string().describe("Harbor item number (ItemId)."),
        unitOfMeasure: z.string().optional().describe("Optional unit to resolve. Accepts codes (EA/SP/CS/CT) or words (each, pack, case, carton)."),
        quantity: z.number().int().positive().optional().describe("Optional quantity to check against the resolved unit's ordering rules.")
    }, async (args) => {
        const session = sessionFrom(args);
        const res = await session.request("POST", `/api/v1.0/Item/${customer(session)}/items`, {
            params: { includeNonSellableUOMs: false },
            body: { Filter: `ItemID eq '${args.itemNumber}'`, Top: 1, OrderBy: "ItemDescription asc" }
        });
        if (!res.success)
            return res;
        const item = unpackItems(res.data)[0];
        if (!item) {
            return { success: false, error: { code: "NotFound", message: `Item ${args.itemNumber} was not found in this customer's sellable catalog.`, retryable: false } };
        }
        const options = buyingOptions(item);
        const payload = {
            itemNumber: itemNumberOf(item) ?? args.itemNumber,
            description: descriptionOf(item),
            category: categoryOf(item),
            defaultUom: defaultUomOf(item),
            buyingOptions: options,
            summary: summarizeBuyingOptions(options)
        };
        if (args.unitOfMeasure !== undefined || args.quantity !== undefined) {
            const resolved = resolveUom(item, args.unitOfMeasure);
            payload.resolved = resolved;
            if (resolved.ok && args.quantity !== undefined) {
                payload.quantityCheck = checkQuantity(resolved.option, args.quantity);
            }
        }
        return ok(payload);
    });
    register(server, "harbor_find_substitute", "Find the substitute item Harbor recommends for an item (useful when it's out of stock, discontinued, or unauthorized). Returns the substitute's full snapshot — availability, deal status, and buying options — so the agent can offer a ready alternative. Returns hasSubstitute:false when none is on file.", {
        ...sessionArgs,
        ...customerArg,
        itemNumber: z.string().describe("Harbor item number (ItemId) to find a substitute for.")
    }, async (args) => {
        const session = sessionFrom(args);
        const lookup = await lookupItem(session, args.itemNumber);
        if (!lookup.success)
            return lookup;
        const item = lookup.data.item;
        if (!item) {
            return { success: false, error: { code: "NotFound", message: `Item ${args.itemNumber} was not found in this customer's sellable catalog.`, retryable: false } };
        }
        const substitute = substituteOf(item);
        const original = {
            itemNumber: itemNumberOf(item) ?? args.itemNumber,
            description: descriptionOf(item),
            availability: availabilityOf(item)
        };
        if (!substitute) {
            return ok({ itemNumber: original.itemNumber, hasSubstitute: false, original, message: "No substitute item is on file for this item." });
        }
        // Fetch the substitute's detail so the agent gets price/availability, not just an id.
        const subLookup = await lookupItem(session, substitute.itemNumber);
        const subItem = subLookup.success ? subLookup.data.item : null;
        return ok({
            itemNumber: original.itemNumber,
            hasSubstitute: true,
            original,
            substitute: subItem
                ? itemSnapshot(subItem)
                : { itemNumber: substitute.itemNumber, description: substitute.description, note: "Substitute is referenced but its detail could not be loaded for this customer." },
            message: `Harbor suggests ${substitute.itemNumber}${substitute.description ? ` (${substitute.description})` : ""} as a substitute.`
        });
    });
    register(server, "harbor_validate_items", "Pre-check item numbers before cart mutations. Returns per-item Valid, Discontinued, Unauthorized, OutOfStock, StoreEquipment, DisplayFixture, or NotFound codes — each with buyingOptions (Each/Case/etc.), availability, a suggested substitute when one is on file, and a buyingSummary.", {
        ...sessionArgs,
        ...customerArg,
        itemNumbers: z.array(z.string()).min(1).max(250)
    }, async (args) => {
        const session = sessionFrom(args);
        return validateItems(session, args.itemNumbers);
    });
    // ── Open Orders ─────────────────────────────────────────────────────────────
    register(server, "harbor_list_open_orders", "List open orders.", {
        ...sessionArgs,
        ...customerArg
    }, async (args) => {
        const session = sessionFrom(args);
        return session.request("POST", "/api/v1.0/OpenOrders/getorders", {
            params: { customerId: customer(session) },
            body: {}
        });
    });
    register(server, "harbor_get_open_order", "Get open order summary, lines, category breakdown, and lock status.", {
        ...sessionArgs,
        ...customerArg,
        orderId: z.string().optional(),
        orderNumber: z.string().optional()
    }, async (args) => {
        const session = sessionFrom(args);
        const docId = args.orderId ?? args.orderNumber ?? session.activeOpenOrderId;
        if (!docId) {
            return { success: false, error: { code: "ORDER_REQUIRED", message: "Provide orderId or orderNumber.", retryable: false } };
        }
        session.activeOpenOrderId = docId;
        const summary = await session.request("POST", "/api/v1.0/OpenOrders/getorders", {
            params: { customerId: customer(session) },
            body: { filter: `DocumentId eq '${docId}'` }
        });
        const lineItems = await session.request("POST", `/api/v1.0/OpenOrders/${customer(session)}/${docId}/getorderlines`, {
            body: {}
        });
        const categoryBreakdown = await session.request("GET", `/api/v1.0/Category/${customer(session)}/GetCategoriesForADocument`, {
            params: { documentId: docId }
        });
        const lockStatus = user(session)
            ? await session.request("POST", "/api/v1.0/OpenOrders/getlockedstatusofmultipleorders", {
                params: { userId: user(session) },
                body: [{ DocumentId: docId, DocumentType: "Order" }],
                allowMutation: true
            })
            : { success: false, error: { code: "USER_ID_REQUIRED", message: "Set userId for lock status.", retryable: false } };
        return ok({ summary, lineItems, categoryBreakdown, lockStatus });
    });
    register(server, "harbor_get_open_order_category_breakdown", "Get open order category breakdown chart data.", {
        ...sessionArgs,
        ...customerArg,
        orderId: z.string()
    }, async (args) => {
        const session = sessionFrom(args);
        return session.request("GET", `/api/v1.0/Category/${customer(session)}/GetCategoriesForADocument`, {
            params: { documentId: args.orderId }
        });
    });
    register(server, "harbor_search_open_order_items", "Search within an open order's line items.", {
        ...sessionArgs,
        ...customerArg,
        orderId: z.string(),
        query: z.string()
    }, async (args) => {
        const session = sessionFrom(args);
        const itemLookup = await session.request("POST", `/api/v1.0/Item/${customer(session)}/items`, {
            params: { includeNonSellableUOMs: false },
            body: { Filter: `ItemID eq '${args.query}'`, Top: 24, OrderBy: "ItemDescription asc" }
        });
        const lines = await session.request("POST", `/api/v1.0/OpenOrders/${customer(session)}/${args.orderId}/getorderlines`, {
            body: { searchTerm: args.query }
        });
        return ok({ itemLookup, lines });
    });
    register(server, "harbor_filter_open_order_items", "Filter open order line items.", {
        ...sessionArgs,
        ...customerArg,
        orderId: z.string(),
        filters: z.record(z.string(), z.unknown()).optional()
    }, async (args) => {
        const session = sessionFrom(args);
        return session.request("POST", `/api/v1.0/OpenOrders/${customer(session)}/${args.orderId}/getorderlines`, {
            body: args.filters ?? {}
        });
    });
    // ── Order History ───────────────────────────────────────────────────────────
    register(server, "harbor_list_order_history", "List historical orders/payments/invoices/credits.", {
        ...sessionArgs,
        ...customerArg,
        tab: z.enum(["all", "payments", "invoices", "credits"]).default("all"),
        page: z.number().int().positive().default(1),
        pageSize: z.number().int().positive().max(10000).default(12),
        dateFrom: z.string().optional(),
        dateTo: z.string().optional(),
        status: z.string().optional()
    }, async (args) => {
        const session = sessionFrom(args);
        const map = {
            all: "(DocumentType eq 'Payment' or DocumentType eq 'Invoice' or DocumentType eq 'Credit_Memo')",
            payments: "DocumentType eq 'Payment'",
            invoices: "DocumentType eq 'Invoice'",
            credits: "DocumentType eq 'Credit_Memo'"
        };
        return session.request("POST", `/api/v1.0/OrderHistory/${customer(session)}/GetOrderHistory`, {
            body: { top: args.pageSize, skip: (args.page - 1) * args.pageSize, orderby: "PostedDate desc", filter: map[args.tab] }
        });
    });
    register(server, "harbor_get_historical_order", "Get posted order header and line details by document ID.", {
        ...sessionArgs,
        ...customerArg,
        documentId: z.string()
    }, async (args) => {
        const session = sessionFrom(args);
        const header = await session.request("GET", `/api/v2.0/OrderHistory/${customer(session)}/GetPostedDocumentHeader`, {
            params: { documentId: args.documentId }
        });
        const lines = await session.request("GET", `/api/v2.0/OrderHistory/${customer(session)}/GetPostedDocumentLines`, {
            params: { documentId: args.documentId }
        });
        return ok({ header, lines });
    });
    register(server, "harbor_get_payment", "Get a payment document by ID.", {
        ...sessionArgs,
        ...customerArg,
        documentId: z.string()
    }, async (args) => {
        const session = sessionFrom(args);
        return session.request("GET", `/api/v2.0/OrderHistory/${customer(session)}/GetPostedDocumentHeader`, {
            params: { documentId: args.documentId }
        });
    });
    register(server, "harbor_get_invoice", "Get an invoice document and its lines by document ID.", {
        ...sessionArgs,
        ...customerArg,
        documentId: z.string()
    }, async (args) => {
        const session = sessionFrom(args);
        const header = await session.request("GET", `/api/v2.0/OrderHistory/${customer(session)}/GetPostedDocumentHeader`, {
            params: { documentId: args.documentId }
        });
        const lines = await session.request("GET", `/api/v2.0/OrderHistory/${customer(session)}/GetPostedDocumentLines`, {
            params: { documentId: args.documentId }
        });
        return ok({ header, lines });
    });
    register(server, "harbor_get_credit", "Get a credit memo by document ID.", {
        ...sessionArgs,
        ...customerArg,
        documentId: z.string()
    }, async (args) => {
        const session = sessionFrom(args);
        const header = await session.request("GET", `/api/v2.0/OrderHistory/${customer(session)}/GetPostedDocumentHeader`, {
            params: { documentId: args.documentId }
        });
        const lines = await session.request("GET", `/api/v2.0/OrderHistory/${customer(session)}/GetPostedDocumentLines`, {
            params: { documentId: args.documentId }
        });
        return ok({ header, lines });
    });
    // ── Blanket Orders ──────────────────────────────────────────────────────────
    register(server, "harbor_list_blanket_orders", "Get blanket-order lines.", {
        ...sessionArgs,
        ...customerArg
    }, async (args) => {
        const session = sessionFrom(args);
        return session.request("POST", `/api/v1.0/OpenOrders/${customer(session)}/blanketorders`, { body: {} });
    });
    register(server, "harbor_get_blanket_order", "Get blanket order line details.", {
        ...sessionArgs,
        ...customerArg,
        orderId: z.string()
    }, async (args) => {
        const session = sessionFrom(args);
        return session.request("POST", `/api/v1.0/OpenOrders/${customer(session)}/${args.orderId}/getorderlines`, { body: {} });
    });
    // ── Shopping Lists ──────────────────────────────────────────────────────────
    register(server, "harbor_list_shopping_lists", "List shopping lists.", {
        ...sessionArgs,
        ...customerArg
    }, async (args) => {
        const session = sessionFrom(args);
        return session.request("POST", `/api/v1.0/ShoppingList/${customer(session)}/getlists`, {
            body: { OrderBy: "SequenceNo asc", Filter: "" }
        });
    });
    register(server, "harbor_get_shopping_list", "Get shopping list lines.", {
        ...sessionArgs,
        ...customerArg,
        listId: z.string().optional(),
        view: z.enum(["by_list", "alphabetical", "by_category"]).default("by_list"),
        query: z.string().optional(),
        page: z.number().int().positive().default(1),
        pageSize: z.number().int().positive().max(500).default(100),
        filters: filtersSchema
    }, async (args) => {
        const session = sessionFrom(args);
        const params = { orderby: args.view === "alphabetical" ? "ItemDescription" : "SequenceNo" };
        if (args.query)
            params.searchTerm = args.query;
        if (args.filters)
            params.filter = buildItemFilter(args.filters);
        const path = args.listId
            ? `/api/v1.0/ShoppingList/${customer(session)}/${args.listId}/lines`
            : `/api/v1.0/ShoppingList/${customer(session)}/GetLines`;
        return session.request("GET", path, { params });
    });
    // ── Authorizations ──────────────────────────────────────────────────────────
    register(server, "harbor_list_authorizations", "List authorization books/status data.", {
        ...sessionArgs,
        ...customerArg
    }, async (args) => {
        const session = sessionFrom(args);
        return session.request("GET", "/api/v1.0/ItemAuthorization/getauthorizationbooks", {
            params: { customerIds: customer(session) }
        });
    });
    register(server, "harbor_get_authorization_status", "Get authorization status for one product.", {
        ...sessionArgs,
        ...customerArg,
        itemNumber: z.string()
    }, async (args) => {
        const session = sessionFrom(args);
        const product = await session.request("POST", `/api/v1.0/Item/${customer(session)}/items`, {
            params: { includeNonSellableUOMs: false },
            body: { Filter: `ItemID eq '${args.itemNumber}'`, Top: 1, OrderBy: "ItemDescription asc" }
        });
        return ok({ itemNumber: args.itemNumber, product });
    });
    // ── Retail Pricing / SRP ────────────────────────────────────────────────────
    register(server, "harbor_list_srp_books", "List SRP books.", {
        ...sessionArgs,
        ...customerArg,
        status: z.enum(["active", "archived"]).default("active"),
        search: z.string().optional(),
        sortBy: z.string().default("name_asc")
    }, async (args) => {
        const session = sessionFrom(args);
        return session.request("GET", "/api/v1.0/RetailPricing/books/", {
            params: { customerIds: customer(session), status: args.status, search: args.search, sortBy: args.sortBy }
        });
    });
    register(server, "harbor_get_srp_book", "Get SRP book rules/items.", {
        ...sessionArgs,
        ...customerArg,
        bookId: z.string(),
        page: z.number().int().positive().default(1),
        pageSize: z.number().int().positive().max(500).default(100),
        search: z.string().optional()
    }, async (args) => {
        const session = sessionFrom(args);
        return session.request("GET", `/odata/v1.0/RetailPricing/${customer(session)}/GetBookRules`, {
            params: { bookId: args.bookId, top: args.pageSize, skip: (args.page - 1) * args.pageSize, searchTerm: args.search }
        });
    });
    register(server, "harbor_search_srp_books", "Search SRP books.", {
        ...sessionArgs,
        ...customerArg,
        query: z.string()
    }, async (args) => {
        const session = sessionFrom(args);
        return session.request("GET", "/api/v1.0/RetailPricing/books/", {
            params: { customerIds: customer(session), search: args.query }
        });
    });
    // ── Account / Resources ─────────────────────────────────────────────────────
    register(server, "harbor_get_account", "Get account/company/profile info.", {
        ...sessionArgs,
        ...customerArg
    }, async (args) => {
        const session = sessionFrom(args);
        const corporate = await session.request("GET", "/api/v1.0/CompanyInfo/corporateCompanyInfo");
        const warehouses = await session.request("GET", "/api/v1.0/CompanyInfo/allWarehouseLocationInfo");
        const company = await session.request("GET", `/api/v1.0/CompanyInfo/${customer(session)}/companyInfo`);
        return ok({ corporate, warehouses, company });
    });
    register(server, "harbor_list_resources", "List resources.", {
        ...sessionArgs,
        ...customerArg,
        search: z.string().optional(),
        category: z.string().optional(),
        page: z.number().int().positive().default(1)
    }, async (args) => {
        const session = sessionFrom(args);
        // Try the Power BI reports endpoint for dynamic resources
        const reports = await session.request("GET", `/api/v1.0/Report/${customer(session)}/powerbireports`);
        const staticResources = [
            {
                resourceId: "equipment-guide",
                name: "Equipment Guide",
                type: "embedded_flipbook",
                category: "equipment",
                url: "https://www.publuu.com/flip-book/960453/2315286"
            }
        ];
        return ok({ staticResources, reports });
    });
    register(server, "harbor_get_resource", "Get resource details by ID.", {
        ...sessionArgs,
        ...customerArg,
        resourceId: z.string()
    }, async (args) => {
        if (args.resourceId === "equipment-guide") {
            return ok({ resourceId: "equipment-guide", url: "https://www.publuu.com/flip-book/960453/2315286" });
        }
        // Try Power BI access token for report resources
        const session = sessionFrom(args);
        return session.request("GET", `/api/v1.0/Report/${customer(session)}/${args.resourceId}/powerbiaccesstoken`);
    });
    register(server, "harbor_search_resources", "Search resources.", {
        ...sessionArgs,
        ...customerArg,
        query: z.string()
    }, async (args) => {
        const session = sessionFrom(args);
        const reports = await session.request("GET", `/api/v1.0/Report/${customer(session)}/powerbireports`);
        const staticResources = [
            { resourceId: "equipment-guide", name: "Equipment Guide", category: "equipment" }
        ];
        const q = args.query.toLowerCase();
        const filtered = staticResources.filter(r => r.name.toLowerCase().includes(q) || r.category.toLowerCase().includes(q));
        return ok({ query: args.query, staticMatches: filtered, reports });
    });
    // ── Utility ─────────────────────────────────────────────────────────────────
    register(server, "harbor_get_agent_guide", "Return the recommended agent workflow for fast, safe Harbor ordering sessions.", {
        ...sessionArgs
    }, async (args) => {
        const session = getSession(args.sessionKey);
        return ok({
            purpose: "Use this guide before long Harbor tasks so agents pick fast, safe tools instead of broad expensive reads.",
            startup: [
                "Call harbor_setup_check to verify auth, customer context, and mutation posture.",
                "If not authenticated, call harbor_authenticate (no arguments). If that returns AUTH_NOT_CONFIGURED, call harbor_login_start, give the user the local URL to sign in, then harbor_login_wait. Never ask the user for a password or pass one to a tool.",
                "Use harbor_switch_store when the user asks to work on a different customer/store."
            ],
            cartAudit: [
                "Prefer harbor_list_cart_lines for cart audits and cleanup planning.",
                "Use harbor_get_cart only when full nested Harbor cart details are explicitly needed.",
                "Use harbor_remove_multiple_cart_items for bulk cleanup after the user approves cart changes."
            ],
            itemSelection: [
                "Use harbor_browse_catalog or harbor_search_catalog with default filters for retail products.",
                "Call harbor_get_buying_options to understand how an item is bought (Each/Case/etc.), pack sizes, deal pricing, and best value per piece before choosing a unit and quantity.",
                "Call harbor_validate_items before any batch add.",
                "When an item is OutOfStock/Discontinued/Unauthorized, check the result's substitute (or call harbor_find_substitute) and offer the alternative instead of just skipping.",
                "Treat Discontinued, Unauthorized, OutOfStock, StoreEquipment, DisplayFixture, and NotFound as skip reasons unless the user explicitly overrides."
            ],
            confirmAndReplenish: [
                "Before checkout, call harbor_get_order_draft and show the human the itemized, priced order (lines, subtotal, deal savings, and anything needing attention).",
                "Use harbor_get_par_replenishment to suggest reorder-to-par quantities from a list, the cart, or explicit items.",
                "Preview any cart mutation with dryRun:true to see the exact request and impact without changing anything (also useful to reconcile after a timeout instead of blind-retrying)."
            ],
            mutations: [
                "Before live changes, explain the exact intended cart/order/list mutation and get explicit user approval.",
                "Call harbor_set_permissions with mutations:\"enabled\" only after approval.",
                "Pass confirm:true on the specific mutation call."
            ],
            recommendedTools: {
                fastCartRead: "harbor_list_cart_lines",
                fullCartRead: "harbor_get_cart",
                orderConfirmation: "harbor_get_order_draft",
                buyingOptions: "harbor_get_buying_options",
                substitute: "harbor_find_substitute",
                parReplenishment: "harbor_get_par_replenishment",
                itemPreflight: "harbor_validate_items",
                batchAdd: "harbor_add_multiple_to_cart",
                previewMutation: "any cart mutation with dryRun:true",
                batchRemove: "harbor_remove_multiple_cart_items",
                categoryBrowse: "harbor_list_harbor_categories",
                health: "harbor_health_check"
            },
            session: session.state
        });
    });
    register(server, "harbor_setup_check", "Check local MCP configuration and session readiness without requiring a live Harbor request.", {
        ...sessionArgs
    }, async (args) => {
        const session = getSession(args.sessionKey);
        const missing = [];
        if (!session.authToken)
            missing.push("authToken");
        if (!session.userId)
            missing.push("userId");
        if (!session.customerId)
            missing.push("customerId");
        return ok({
            readyForReads: !!session.authToken && !!session.customerId,
            readyForCartMutations: !!session.authToken && !!session.userId && !!session.customerId && (session.mutationsEnabled === true || DEFAULTS.liveMutationsEnabled),
            missing,
            config: {
                apiBaseUrl: DEFAULTS.apiBaseUrl,
                authDomain: DEFAULTS.authDomain,
                defaultCustomerConfigured: !!DEFAULTS.defaultCustomerId,
                defaultUserConfigured: !!DEFAULTS.defaultUserId,
                bearerTokenConfigured: !!DEFAULTS.bearerToken,
                envCredentialsConfigured: session.hasEnvCredentials,
                liveMutationOverrideEnabled: DEFAULTS.liveMutationsEnabled,
                requestTimeoutMs: DEFAULTS.requestTimeoutMs
            },
            nextSteps: missing.length
                ? (session.hasEnvCredentials
                    ? [
                        "Call harbor_authenticate (no arguments). The server signs itself in using its stored/configured credentials and auto-selects your store when you have only one.",
                        "If you have multiple stores, harbor_authenticate returns availableStores — call harbor_switch_store with the storeId you want.",
                        "Never ask the user for a password or pass one to a tool — credentials live in the server, not the conversation."
                    ]
                    : [
                        "Call harbor_login_start, give the user the returned local (127.0.0.1) URL to sign in, then call harbor_login_wait. This stores a refresh token so it is a one-time step.",
                        "Or the operator can set HARBOR_BEARER_TOKEN, or HARBOR_EMAIL and HARBOR_PASSWORD, in the MCP server's environment, then call harbor_authenticate.",
                        "Do NOT ask the user to paste a password into the conversation — that is never required and never appropriate."
                    ])
                : [
                    "Use harbor_get_agent_guide for recommended workflows.",
                    "Use harbor_health_check for a lightweight live Harbor check."
                ],
            session: session.state
        });
    });
    register(server, "harbor_health_check", "Check MCP session plus lightweight Harbor calls.", {
        ...sessionArgs,
        ...customerArg
    }, async (args) => {
        const session = sessionFrom(args);
        const cart = await getCart(session, false);
        return ok({ sessionValid: !!session.authToken, session: session.state, cartSummary: cart, serverTime: new Date().toISOString() });
    });
    register(server, "harbor_get_deals", "Get dashboard deals/new/seasonal products.", {
        ...sessionArgs,
        ...customerArg,
        section: z.enum(["deals", "new", "seasonal"]).default("deals")
    }, async (args) => {
        const session = sessionFrom(args);
        if (args.section === "seasonal") {
            return session.request("GET", `/api/v1.0/SeasonalItems/${customer(session)}/items`, { params: { top: 10, orderby: "AddedDate desc" } });
        }
        return session.request("POST", `/api/v2.0/Deal/${customer(session)}/deals`, { body: { section: args.section } });
    });
    register(server, "harbor_view_all_deals", "Get paginated deals/new/seasonal products.", {
        ...sessionArgs,
        ...customerArg,
        section: z.enum(["deals", "new", "seasonal"]),
        page: z.number().int().positive().default(1),
        pageSize: z.number().int().positive().max(100).default(24)
    }, async (args) => {
        const session = sessionFrom(args);
        if (args.section === "seasonal") {
            return session.request("GET", `/api/v1.0/SeasonalItems/${customer(session)}/items`, {
                params: { top: args.pageSize, skip: (args.page - 1) * args.pageSize, orderby: "AddedDate desc" }
            });
        }
        return session.request("POST", `/api/v2.0/Deal/${customer(session)}/deals`, {
            body: { Top: args.pageSize, Skip: (args.page - 1) * args.pageSize, section: args.section }
        });
    });
    registerMutatingTools(server);
}
// ── Mutation helpers ──────────────────────────────────────────────────────────
function guardMutation(name, confirm, sessionKey) {
    const session = sessionKey ? getSession(sessionKey) : undefined;
    if (!canRunMutation(confirm, session?.mutationsEnabled)) {
        return { success: false, error: mutationBlockedError(name) };
    }
    return null;
}
// Standard preview payload for a dryRun mutation: the exact request that would
// be sent and its projected impact, with nothing executed.
function dryRunResult(wouldCall, impact) {
    return ok({ dryRun: true, executed: false, wouldCall, impact });
}
function registerMutatingTools(server) {
    function register(s, name, desc, schema, handler) {
        // Make all fields optional so the sandbox guard can fire before MCP schema validation rejects
        // calls that omit payload-specific fields (e.g. itemNumber). Fields with .default() still
        // apply their defaults; fields without are undefined but never reached when the guard blocks.
        const optionalSchema = {};
        for (const [k, v] of Object.entries(schema)) {
            optionalSchema[k] = v.optional();
        }
        s.registerTool(name, { title: name, description: desc, inputSchema: optionalSchema }, async (args) => jsonContent(await handler(args)));
    }
    // ── Cart mutations ────────────────────────────────────────────────────────
    register(server, "harbor_add_to_cart", "Add one item to the cart. unitOfMeasure accepts a code (EA/SP/CS/CT) or a word (each, pack, case, carton); quantity counts those units, so quantity:2 + unitOfMeasure:'case' means 2 cases. Validates the unit and quantity against the item's ordering rules and reports how many retail pieces were ordered. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg, ...dryRunArg,
        itemNumber: z.string().describe("Harbor item number (ItemId)."),
        quantity: z.number().int().positive().default(1).describe("Number of buying units (not retail pieces)."),
        unitOfMeasure: z.string().optional().describe("Buying unit: code (EA/SP/CS/CT) or word (each, pack, case, carton). Defaults to the item's default unit."),
        includeTags: z.boolean().default(false).describe("Include display tag on this cart line.")
    }, async (args) => {
        // Real mutations are guarded first (no network calls when blocked). dryRun
        // skips the guard and previews without executing.
        if (!args.dryRun) {
            const guard = guardMutation("harbor_add_to_cart", args.confirm, args.sessionKey);
            if (guard)
                return guard;
        }
        const session = sessionFrom(args);
        const { cartError, cartId } = await requireCart(session);
        if (!cartId)
            return cartError;
        const validation = await validateItems(session, [args.itemNumber]);
        if (!validation.success)
            return validation;
        const result = validation.data.results[0];
        if (!result?.ok) {
            return {
                success: false,
                error: {
                    code: result?.code ?? "GenericNotAdded",
                    message: result?.message ?? "Item could not be added to cart.",
                    retryable: false,
                    details: result
                }
            };
        }
        // Resolve the requested unit (code or word) against the item's real buying options.
        const resolved = resolveFromOptions(result.buyingOptions ?? [], args.unitOfMeasure);
        if (!resolved.ok) {
            return { success: false, error: { code: "InvalidUnitOfMeasure", message: resolved.message, retryable: false, details: { available: resolved.available } } };
        }
        const qtyCheck = checkQuantity(resolved.option, args.quantity);
        if (!qtyCheck.ok) {
            return { success: false, error: { code: "InvalidQuantity", message: qtyCheck.message, retryable: false, details: qtyCheck } };
        }
        const uom = resolved.code ?? args.unitOfMeasure ?? result.unitOfMeasure;
        const line = { ItemId: args.itemNumber, Quantity: args.quantity, IncludeTags: args.includeTags ?? false, LineType: "Shopping" };
        if (uom)
            line.UnitOfMeasure = uom;
        const path = `/api/v1.0/ShoppingCart/${encodeURIComponent(user(session))}/${customer(session)}/${cartId}/addManyLines`;
        const impact = {
            cartId,
            itemNumber: args.itemNumber,
            quantity: args.quantity,
            unitOfMeasure: uom,
            unitName: resolved.option?.name,
            orderedRetailUnits: qtyCheck.totalRetailUnits,
            extendedPrice: qtyCheck.extendedPrice,
            summary: qtyCheck.message
        };
        if (args.dryRun)
            return dryRunResult({ method: "POST", path, body: [line] }, impact);
        const addResponse = await session.request("POST", path, { body: [line], allowMutation: true });
        if (!addResponse.success)
            return addResponse;
        return ok({ ...impact, addResponse: addResponse.data });
    });
    register(server, "harbor_add_multiple_to_cart", "Add multiple items to cart in a single call. Each item's unitOfMeasure accepts a code (EA/SP/CS/CT) or a word (each, pack, case, carton); quantity counts those units. Items with an invalid unit or quantity (below minimum or off the order multiple) are skipped, not silently coerced. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg, ...dryRunArg,
        items: z.array(z.object({
            itemNumber: z.string(),
            quantity: z.number().int().positive().default(1).describe("Number of buying units (not retail pieces)."),
            unitOfMeasure: z.string().optional().describe("Buying unit: code (EA/SP/CS/CT) or word (each, pack, case, carton)."),
            includeTags: z.boolean().default(false)
        })).describe("Array of items to add.")
    }, async (args) => {
        if (!args.dryRun) {
            const guard = guardMutation("harbor_add_multiple_to_cart", args.confirm, args.sessionKey);
            if (guard)
                return guard;
        }
        const session = sessionFrom(args);
        const { cartError, cartId } = await requireCart(session);
        if (!cartId)
            return cartError;
        const validation = await validateItems(session, args.items.map((item) => item.itemNumber));
        if (!validation.success)
            return validation;
        const validationByItem = new Map(validation.data.results.map((result) => [result.itemNumber, result]));
        const accepted = [];
        const skipped = [];
        for (const item of args.items) {
            const result = validationByItem.get(item.itemNumber);
            const quantity = item.quantity ?? 1;
            if (!result?.ok) {
                skipped.push({
                    itemNumber: item.itemNumber,
                    requestedQuantity: quantity,
                    added: false,
                    code: result?.code ?? "GenericNotAdded",
                    message: result?.message ?? "Item could not be added to cart.",
                    validation: result
                });
                continue;
            }
            const resolved = resolveFromOptions(result.buyingOptions ?? [], item.unitOfMeasure);
            if (!resolved.ok) {
                skipped.push({ itemNumber: item.itemNumber, requestedQuantity: quantity, added: false, code: "InvalidUnitOfMeasure", message: resolved.message, validation: result });
                continue;
            }
            const qtyCheck = checkQuantity(resolved.option, quantity);
            if (!qtyCheck.ok) {
                skipped.push({ itemNumber: item.itemNumber, requestedQuantity: quantity, added: false, code: "InvalidQuantity", message: qtyCheck.message, validation: result });
                continue;
            }
            accepted.push({ item, quantity, resolved, qtyCheck, result });
        }
        if (!accepted.length) {
            return ok({
                cartId,
                addedCount: 0,
                skippedCount: skipped.length,
                results: skipped,
                addResponse: null
            });
        }
        const lines = accepted.map(({ item, quantity, resolved, result }) => {
            const l = { ItemId: item.itemNumber, Quantity: quantity, IncludeTags: item.includeTags ?? false, LineType: "Shopping" };
            const uom = resolved.code ?? item.unitOfMeasure ?? result?.unitOfMeasure;
            if (uom)
                l.UnitOfMeasure = uom;
            return l;
        });
        const path = `/api/v1.0/ShoppingCart/${encodeURIComponent(user(session))}/${customer(session)}/${cartId}/addManyLines`;
        if (args.dryRun) {
            return dryRunResult({ method: "POST", path, body: lines }, {
                cartId,
                wouldAddCount: accepted.length,
                wouldSkipCount: skipped.length,
                lines: accepted.map(({ item, quantity, resolved, qtyCheck }) => ({
                    itemNumber: item.itemNumber,
                    quantity,
                    unitOfMeasure: resolved.code,
                    orderedRetailUnits: qtyCheck.totalRetailUnits,
                    extendedPrice: qtyCheck.extendedPrice
                })),
                skipped
            });
        }
        const addResponse = await session.request("POST", path, { body: lines, allowMutation: true });
        if (!addResponse.success)
            return addResponse;
        const added = accepted.map(({ item, quantity, resolved, qtyCheck, result }) => ({
            itemNumber: item.itemNumber,
            requestedQuantity: quantity,
            added: true,
            code: "Added",
            unitOfMeasure: resolved.code,
            unitName: resolved.option?.name,
            orderedRetailUnits: qtyCheck.totalRetailUnits,
            extendedPrice: qtyCheck.extendedPrice,
            summary: qtyCheck.message,
            validation: result
        }));
        return ok({
            cartId,
            addedCount: added.length,
            skippedCount: skipped.length,
            results: [...added, ...skipped],
            addResponse: addResponse.data
        });
    });
    register(server, "harbor_update_cart_item", "Update quantity of a cart line item. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg, ...dryRunArg,
        lineId: z.union([z.string(), z.number()]).describe("Cart line ID (from harbor_get_cart ShoppingCartLines[].Id)."),
        quantity: z.number().int().min(1).describe("New quantity.")
    }, async (args) => {
        if (!args.dryRun) {
            const guard = guardMutation("harbor_update_cart_item", args.confirm, args.sessionKey);
            if (guard)
                return guard;
        }
        const session = sessionFrom(args);
        const { cartError, cartId } = await requireCart(session);
        if (!cartId)
            return cartError;
        const path = `/api/v1.0/ShoppingCart/${encodeURIComponent(user(session))}/${customer(session)}/${cartId}/${args.lineId}/qty`;
        if (args.dryRun) {
            return dryRunResult({ method: "PATCH", path, params: { newQuantity: args.quantity } }, { cartId, lineId: args.lineId, newQuantity: args.quantity });
        }
        return session.request("PATCH", path, { params: { newQuantity: args.quantity }, allowMutation: true });
    });
    register(server, "harbor_remove_cart_item", "Remove a line item from cart. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg, ...dryRunArg,
        lineId: z.union([z.string(), z.number()]).describe("Cart line ID to remove.")
    }, async (args) => {
        if (!args.dryRun) {
            const guard = guardMutation("harbor_remove_cart_item", args.confirm, args.sessionKey);
            if (guard)
                return guard;
        }
        const session = sessionFrom(args);
        const { cartError, cartId } = await requireCart(session);
        if (!cartId)
            return cartError;
        const path = `/api/v1.0/ShoppingCart/${encodeURIComponent(user(session))}/${customer(session)}/${cartId}`;
        if (args.dryRun) {
            return dryRunResult({ method: "DELETE", path, body: [Number(args.lineId)] }, { cartId, removingLineId: Number(args.lineId) });
        }
        return session.request("DELETE", path, { body: [Number(args.lineId)], allowMutation: true });
    });
    register(server, "harbor_remove_multiple_cart_items", "Remove multiple cart line items in one request. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg, ...dryRunArg,
        lineIds: z.array(z.union([z.string(), z.number()])).min(1).max(500).describe("Cart line IDs from harbor_list_cart_lines or harbor_get_cart.")
    }, async (args) => {
        if (!args.dryRun) {
            const guard = guardMutation("harbor_remove_multiple_cart_items", args.confirm, args.sessionKey);
            if (guard)
                return guard;
        }
        const session = sessionFrom(args);
        const { cartError, cartId } = await requireCart(session);
        if (!cartId)
            return cartError;
        const lineIds = [...new Set(args.lineIds.map((lineId) => Number(lineId)).filter(Number.isFinite))];
        if (!lineIds.length) {
            return {
                success: false,
                error: {
                    code: "LINE_IDS_REQUIRED",
                    message: "Provide at least one numeric cart line id.",
                    retryable: false
                }
            };
        }
        const path = `/api/v1.0/ShoppingCart/${encodeURIComponent(user(session))}/${customer(session)}/${cartId}`;
        if (args.dryRun) {
            return dryRunResult({ method: "DELETE", path, body: lineIds }, { cartId, removingCount: lineIds.length, lineIds });
        }
        const response = await session.request("DELETE", path, { body: lineIds, allowMutation: true });
        if (!response.success)
            return response;
        return ok({ cartId, removedCount: lineIds.length, lineIds, response: response.data });
    });
    register(server, "harbor_clear_cart", "Remove all items from cart. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg, ...dryRunArg }, async (args) => {
        if (!args.dryRun) {
            const guard = guardMutation("harbor_clear_cart", args.confirm, args.sessionKey);
            if (guard)
                return guard;
        }
        const session = sessionFrom(args);
        const cartRes = await getCart(session, true);
        if (!cartRes?.success)
            return cartRes;
        const cart = cartRes.data;
        const cartId = cart.Id;
        const lineIds = (cart.ShoppingCartLines ?? []).map((l) => Number(l.Id));
        if (!lineIds.length)
            return ok({ cleared: true, linesRemoved: 0 });
        const path = `/api/v1.0/ShoppingCart/${encodeURIComponent(user(session))}/${customer(session)}/${cartId}`;
        if (args.dryRun) {
            return dryRunResult({ method: "DELETE", path, body: lineIds }, { cartId, wouldClearLines: lineIds.length, lineIds });
        }
        return session.request("DELETE", path, { body: lineIds, allowMutation: true });
    });
    register(server, "harbor_checkout_cart", "Submit the cart as a sales order. HIGH RISK — irreversible. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true. Use dryRun:true (or harbor_get_order_draft) to preview before submitting.", { ...sessionArgs, ...customerArg, ...confirmArg, ...dryRunArg }, async (args) => {
        if (!args.dryRun) {
            const guard = guardMutation("harbor_checkout_cart", args.confirm, args.sessionKey);
            if (guard)
                return guard;
        }
        const session = sessionFrom(args);
        const { cartError, cartId } = await requireCart(session);
        if (!cartId)
            return cartError;
        const path = `/api/v1.0/ShoppingCart/${encodeURIComponent(user(session))}/${customer(session)}/${cartId}/submitsalesorder/`;
        if (args.dryRun) {
            return dryRunResult({ method: "POST", path, params: { sourceClientType: SOURCE_CLIENT_TYPE }, body: {} }, { cartId, note: "This will submit the cart as a sales order. Call harbor_get_order_draft for the itemized, priced preview." });
        }
        return session.request("POST", path, { params: { sourceClientType: SOURCE_CLIENT_TYPE }, body: {}, allowMutation: true });
    });
    // ── Open order mutations ──────────────────────────────────────────────────
    register(server, "harbor_update_open_order", "Update open order header fields (e.g. notes). Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        orderId: z.string(),
        fields: z.record(z.string(), z.unknown()).describe("Fields to update on the order header.")
    }, async (args) => {
        const guard = guardMutation("harbor_update_open_order", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("PUT", `/api/v1.0/OpenOrders/modifyopensalesline`, { params: { customerId: customer(session), documentId: args.orderId, userId: user(session) }, body: args.fields, allowMutation: true });
    });
    register(server, "harbor_add_item_to_open_order", "Add an item to an open order. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        orderId: z.string(),
        itemNumber: z.string(),
        quantity: z.number().int().positive().default(1),
        unitOfMeasure: z.string().optional()
    }, async (args) => {
        const guard = guardMutation("harbor_add_item_to_open_order", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        const body = { ItemId: args.itemNumber, Quantity: args.quantity, Action: "Add" };
        if (args.unitOfMeasure)
            body.UnitOfMeasure = args.unitOfMeasure;
        return session.request("POST", `/api/v1.0/OpenOrders/modifyopensalesline`, { params: { customerId: customer(session), documentId: args.orderId, userId: user(session) }, body, allowMutation: true });
    });
    register(server, "harbor_add_multiple_items_to_open_order", "Add multiple items to an open order. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        orderId: z.string(),
        items: z.array(z.object({
            itemNumber: z.string(),
            quantity: z.number().int().positive().default(1),
            unitOfMeasure: z.string().optional()
        }))
    }, async (args) => {
        const guard = guardMutation("harbor_add_multiple_items_to_open_order", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        const lines = args.items.map((item) => {
            const l = { ItemId: item.itemNumber, Quantity: item.quantity ?? 1, Action: "Add" };
            if (item.unitOfMeasure)
                l.UnitOfMeasure = item.unitOfMeasure;
            return l;
        });
        return session.request("POST", `/api/v1.0/OpenOrders/modifyopensalesline`, { params: { customerId: customer(session), documentId: args.orderId, userId: user(session) }, body: lines, allowMutation: true });
    });
    register(server, "harbor_update_open_order_item_quantity", "Update an open order line item quantity. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        orderId: z.string(),
        lineId: z.string().describe("Open order line ID."),
        quantity: z.number().int().min(0)
    }, async (args) => {
        const guard = guardMutation("harbor_update_open_order_item_quantity", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("PUT", `/api/v1.0/OpenOrders/modifyopensalesline`, { params: { customerId: customer(session), documentId: args.orderId, userId: user(session) }, body: { LineId: args.lineId, Quantity: args.quantity, Action: "Update" }, allowMutation: true });
    });
    register(server, "harbor_remove_item_from_open_order", "Remove a line item from an open order. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        orderId: z.string(),
        lineId: z.string().describe("Open order line ID to remove.")
    }, async (args) => {
        const guard = guardMutation("harbor_remove_item_from_open_order", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("DELETE", `/api/v1.0/OpenOrders/modifyopensalesline`, { params: { customerId: customer(session), documentId: args.orderId, userId: user(session) }, body: { LineId: args.lineId, Action: "Delete" }, allowMutation: true });
    });
    register(server, "harbor_toggle_display_tag", "Toggle a display tag on an open order line item. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        orderId: z.string(),
        lineId: z.string(),
        includeTags: z.boolean().describe("true = include tag, false = exclude tag.")
    }, async (args) => {
        const guard = guardMutation("harbor_toggle_display_tag", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("PUT", `/api/v1.0/OpenOrders/modifyopensalesline`, { params: { customerId: customer(session), documentId: args.orderId, userId: user(session) }, body: { LineId: args.lineId, IncludeTags: args.includeTags, Action: "UpdateTag" }, allowMutation: true });
    });
    register(server, "harbor_bulk_toggle_display_tags", "Bulk toggle display tags on open order lines. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        orderId: z.string(),
        includeTags: z.boolean().describe("Apply to all lines."),
        lineIds: z.array(z.string()).optional().describe("Specific line IDs. Omit for all lines.")
    }, async (args) => {
        const guard = guardMutation("harbor_bulk_toggle_display_tags", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("PUT", `/api/v1.0/OpenOrders/modifyopensalesline`, { params: { customerId: customer(session), documentId: args.orderId, userId: user(session) }, body: { LineIds: args.lineIds, IncludeTags: args.includeTags, Action: "BulkUpdateTag" }, allowMutation: true });
    });
    register(server, "harbor_submit_open_order", "Submit/finalize an open order. HIGH RISK — irreversible. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        orderId: z.string()
    }, async (args) => {
        const guard = guardMutation("harbor_submit_open_order", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        // Copy open order to cart, then submit from cart
        return session.request("POST", `/api/v1.0/OpenOrders/${customer(session)}/${args.orderId}/${user(session)}/copyopenordertocart`, { body: {}, allowMutation: true });
    });
    register(server, "harbor_lock_open_order", "Lock an open order to prevent editing. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        orderId: z.string()
    }, async (args) => {
        const guard = guardMutation("harbor_lock_open_order", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("POST", `/api/v1.0/OpenOrders/getorderlockedstatus`, { params: { documentId: args.orderId, userId: user(session), documentType: "Order", action: "lock" }, body: {}, allowMutation: true });
    });
    register(server, "harbor_unlock_open_order", "Unlock an open order to allow editing. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        orderId: z.string()
    }, async (args) => {
        const guard = guardMutation("harbor_unlock_open_order", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("POST", `/api/v1.0/OpenOrders/getorderlockedstatus`, { params: { documentId: args.orderId, userId: user(session), documentType: "Order", action: "unlock" }, body: {}, allowMutation: true });
    });
    register(server, "harbor_delete_open_order", "Delete an open order. HIGH RISK — irreversible. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        orderId: z.string()
    }, async (args) => {
        const guard = guardMutation("harbor_delete_open_order", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("DELETE", `/api/v1.0/OpenOrders/${customer(session)}/${args.orderId}`, { params: { userId: user(session) }, body: {}, allowMutation: true });
    });
    register(server, "harbor_create_open_order", "Create a new open order. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        orderType: z.string().default("ORDER").describe("Order type, e.g. ORDER."),
        notes: z.string().optional()
    }, async (args) => {
        const guard = guardMutation("harbor_create_open_order", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        const body = { CustomerId: customer(session), DocumentType: args.orderType };
        if (args.notes)
            body.Notes = args.notes;
        return session.request("POST", `/api/v1.0/OpenOrders/getorders`, { params: { customerId: customer(session) }, body, allowMutation: true });
    });
    register(server, "harbor_reorder", "Reorder a previously posted document by copying it to the cart. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        documentId: z.string().describe("Posted document ID to reorder.")
    }, async (args) => {
        const guard = guardMutation("harbor_reorder", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        const { cartError, cartId } = await requireCart(session);
        if (!cartId)
            return cartError;
        return session.request("POST", `/api/v1.0/OrderHistory/${customer(session)}/${args.documentId}/${user(session)}/copyposteddocumenttocart`, { body: {}, allowMutation: true });
    });
    // ── Blanket order mutations ───────────────────────────────────────────────
    register(server, "harbor_create_blanket_order", "Create a new blanket order. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        name: z.string().optional()
    }, async (args) => {
        const guard = guardMutation("harbor_create_blanket_order", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        const body = { CustomerId: customer(session), DocumentType: "BLANKET" };
        if (args.name)
            body.Name = args.name;
        return session.request("POST", `/api/v1.0/OpenOrders/getorders`, { params: { customerId: customer(session) }, body, allowMutation: true });
    });
    register(server, "harbor_add_item_to_blanket_order", "Add an item to a blanket order. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        orderId: z.string(),
        itemNumber: z.string(),
        quantity: z.number().int().positive().default(1),
        unitOfMeasure: z.string().optional()
    }, async (args) => {
        const guard = guardMutation("harbor_add_item_to_blanket_order", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        const body = { ItemId: args.itemNumber, Quantity: args.quantity, Action: "Add" };
        if (args.unitOfMeasure)
            body.UnitOfMeasure = args.unitOfMeasure;
        return session.request("POST", `/api/v1.0/OpenOrders/modifyopensalesline`, { params: { customerId: customer(session), documentId: args.orderId, userId: user(session) }, body, allowMutation: true });
    });
    register(server, "harbor_update_blanket_order_item", "Update quantity on a blanket order line. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        orderId: z.string(),
        lineId: z.string(),
        quantity: z.number().int().min(0)
    }, async (args) => {
        const guard = guardMutation("harbor_update_blanket_order_item", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("PUT", `/api/v1.0/OpenOrders/modifyopensalesline`, { params: { customerId: customer(session), documentId: args.orderId, userId: user(session) }, body: { LineId: args.lineId, Quantity: args.quantity, Action: "Update" }, allowMutation: true });
    });
    register(server, "harbor_remove_item_from_blanket_order", "Remove a line from a blanket order. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        orderId: z.string(),
        lineId: z.string()
    }, async (args) => {
        const guard = guardMutation("harbor_remove_item_from_blanket_order", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("DELETE", `/api/v1.0/OpenOrders/modifyopensalesline`, { params: { customerId: customer(session), documentId: args.orderId, userId: user(session) }, body: { LineId: args.lineId, Action: "Delete" }, allowMutation: true });
    });
    register(server, "harbor_push_blanket_to_open_order", "Copy blanket order lines into a new or existing open order. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        blanketOrderId: z.string(),
        targetOrderId: z.string().optional().describe("Existing open order ID. Omit to create a new order.")
    }, async (args) => {
        const guard = guardMutation("harbor_push_blanket_to_open_order", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("POST", `/api/v1.0/OpenOrders/${customer(session)}/${args.blanketOrderId}/${user(session)}/copyopenordertocart`, { body: args.targetOrderId ? { TargetDocumentId: args.targetOrderId } : {}, allowMutation: true });
    });
    // ── Shopping list mutations ───────────────────────────────────────────────
    register(server, "harbor_create_shopping_list", "Create a new shopping list. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        name: z.string().describe("Name for the new shopping list.")
    }, async (args) => {
        const guard = guardMutation("harbor_create_shopping_list", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("POST", `/api/v1.0/ShoppingList/${customer(session)}`, { params: { listName: args.name }, body: { ListName: args.name }, allowMutation: true });
    });
    register(server, "harbor_rename_shopping_list", "Rename an existing shopping list. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        listId: z.union([z.string(), z.number()]),
        name: z.string().describe("New name for the shopping list.")
    }, async (args) => {
        const guard = guardMutation("harbor_rename_shopping_list", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("PUT", `/api/v1.0/ShoppingList/${customer(session)}/${args.listId}`, { body: { ShoppingListName: args.name }, allowMutation: true });
    });
    register(server, "harbor_delete_shopping_list", "Delete a shopping list. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        listId: z.union([z.string(), z.number()])
    }, async (args) => {
        const guard = guardMutation("harbor_delete_shopping_list", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("DELETE", `/api/v1.0/ShoppingList/${customer(session)}/${args.listId}`, { body: {}, allowMutation: true });
    });
    register(server, "harbor_add_item_to_shopping_list", "Add one item to a shopping list. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        listId: z.union([z.string(), z.number()]),
        itemNumber: z.string(),
        quantity: z.number().int().positive().default(1),
        unitOfMeasure: z.string().optional()
    }, async (args) => {
        const guard = guardMutation("harbor_add_item_to_shopping_list", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        const body = { ItemId: args.itemNumber, Quantity: args.quantity };
        if (args.unitOfMeasure)
            body.UnitOfMeasure = args.unitOfMeasure;
        return session.request("POST", `/api/v1.0/ShoppingList/${customer(session)}/${args.listId}/line`, { body, allowMutation: true });
    });
    register(server, "harbor_add_multiple_items_to_shopping_list", "Add multiple items to a shopping list. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        listId: z.union([z.string(), z.number()]),
        items: z.array(z.object({
            itemNumber: z.string(),
            quantity: z.number().int().positive().default(1),
            unitOfMeasure: z.string().optional()
        }))
    }, async (args) => {
        const guard = guardMutation("harbor_add_multiple_items_to_shopping_list", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        const lines = args.items.map((item) => {
            const l = { ItemId: item.itemNumber, Quantity: item.quantity ?? 1 };
            if (item.unitOfMeasure)
                l.UnitOfMeasure = item.unitOfMeasure;
            return l;
        });
        return session.request("POST", `/api/v1.0/ShoppingList/${customer(session)}/${args.listId}/lines`, { body: lines, allowMutation: true });
    });
    register(server, "harbor_remove_item_from_shopping_list", "Remove an item from a shopping list. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        listId: z.union([z.string(), z.number()]),
        lineId: z.union([z.string(), z.number()]).describe("Shopping list line ID.")
    }, async (args) => {
        const guard = guardMutation("harbor_remove_item_from_shopping_list", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("DELETE", `/api/v1.0/ShoppingList/${customer(session)}/${args.listId}/${args.lineId}`, { body: {}, allowMutation: true });
    });
    register(server, "harbor_add_shopping_list_to_cart", "Copy all shopping list items into the cart. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        listId: z.union([z.string(), z.number()])
    }, async (args) => {
        const guard = guardMutation("harbor_add_shopping_list_to_cart", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        const { cartError, cartId } = await requireCart(session);
        if (!cartId)
            return cartError;
        return session.request("POST", `/api/v1.0/ShoppingList/${customer(session)}/${args.listId}/${user(session)}/${cartId}/addtocart`, { body: {}, allowMutation: true });
    });
    register(server, "harbor_add_shopping_list_to_open_order", "Copy all shopping list items into an open order. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        listId: z.union([z.string(), z.number()]),
        orderId: z.string().describe("Target open order document ID.")
    }, async (args) => {
        const guard = guardMutation("harbor_add_shopping_list_to_open_order", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("POST", `/api/v1.0/ShoppingList/${customer(session)}/${args.listId}/${user(session)}/${args.orderId}/addtoorder`, { body: {}, allowMutation: true });
    });
    // ── Authorization mutations ───────────────────────────────────────────────
    register(server, "harbor_request_authorization", "Request item authorization. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        itemIds: z.array(z.string()).describe("Item numbers to request authorization for."),
        notes: z.string().optional()
    }, async (args) => {
        const guard = guardMutation("harbor_request_authorization", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("POST", `/api/v1.0/ItemAuthorization/${customer(session)}/book/create`, { body: { ItemIds: args.itemIds, Notes: args.notes }, allowMutation: true });
    });
    // ── SRP / Retail Pricing mutations ────────────────────────────────────────
    register(server, "harbor_create_srp_book", "Create a new SRP price book. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        name: z.string().describe("Name for the SRP book."),
        fromTemplateBookId: z.string().optional().describe("Optional: create from an existing book template.")
    }, async (args) => {
        const guard = guardMutation("harbor_create_srp_book", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        if (args.fromTemplateBookId) {
            return session.request("POST", `/api/v1.0/RetailPricing/${customer(session)}/book/createFromTemplate`, { body: { Name: args.name, TemplateBookId: args.fromTemplateBookId, BookOwner: customer(session) }, allowMutation: true });
        }
        return session.request("POST", `/api/v1.0/RetailPricing/${customer(session)}/book`, { body: { Name: args.name, BookOwner: customer(session) }, allowMutation: true });
    });
    register(server, "harbor_rename_srp_book", "Rename an SRP price book. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        bookId: z.string(),
        name: z.string()
    }, async (args) => {
        const guard = guardMutation("harbor_rename_srp_book", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("PUT", `/api/v1.0/RetailPricing/${args.bookId}/book`, { body: { Name: args.name }, allowMutation: true });
    });
    register(server, "harbor_archive_srp_book", "Archive an SRP price book. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        bookId: z.string()
    }, async (args) => {
        const guard = guardMutation("harbor_archive_srp_book", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("PUT", `/api/v1.0/RetailPricing/${args.bookId}/book/status`, { body: { Status: "ARCHIVED" }, allowMutation: true });
    });
    register(server, "harbor_delete_srp_book", "Delete an SRP price book. HIGH RISK. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        bookId: z.string()
    }, async (args) => {
        const guard = guardMutation("harbor_delete_srp_book", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("DELETE", `/api/v1.0/RetailPricing/${customer(session)}/book`, { params: { bookId: args.bookId }, body: {}, allowMutation: true });
    });
    register(server, "harbor_add_item_to_srp_book", "Add an item pricing rule to an SRP book. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        bookId: z.string(),
        itemNumber: z.string(),
        price: z.number().positive().describe("Retail price for this item in this book."),
        unitOfMeasure: z.string().optional()
    }, async (args) => {
        const guard = guardMutation("harbor_add_item_to_srp_book", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        const body = { BookId: args.bookId, ItemId: args.itemNumber, Price: args.price };
        if (args.unitOfMeasure)
            body.UnitOfMeasure = args.unitOfMeasure;
        return session.request("POST", `/api/v1.0/RetailPricing/${customer(session)}/rule`, { body, allowMutation: true });
    });
    register(server, "harbor_update_srp_price", "Update a pricing rule in an SRP book. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        bookId: z.string(),
        ruleId: z.string(),
        price: z.number().positive()
    }, async (args) => {
        const guard = guardMutation("harbor_update_srp_price", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("PUT", `/api/v1.0/RetailPricing/${customer(session)}/rules/${args.ruleId}`, { body: { BookId: args.bookId, Price: args.price }, allowMutation: true });
    });
    register(server, "harbor_remove_item_from_srp_book", "Remove a pricing rule from an SRP book. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        bookId: z.string(),
        ruleId: z.string()
    }, async (args) => {
        const guard = guardMutation("harbor_remove_item_from_srp_book", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("DELETE", `/api/v1.0/RetailPricing/${customer(session)}/rules/${args.ruleId}`, { params: { bookId: args.bookId }, body: {}, allowMutation: true });
    });
    register(server, "harbor_assign_store_to_srp_book", "Assign a store to an SRP price book. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        bookId: z.string(),
        storeId: z.string().describe("Customer/store ID to assign.")
    }, async (args) => {
        const guard = guardMutation("harbor_assign_store_to_srp_book", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("POST", `/api/v1.0/RetailPricing/${args.bookId}/book/assignCustomers`, { body: { CustomerIds: [args.storeId] }, allowMutation: true });
    });
    register(server, "harbor_unassign_store_from_srp_book", "Remove a store assignment from an SRP book. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        bookId: z.string(),
        storeId: z.string()
    }, async (args) => {
        const guard = guardMutation("harbor_unassign_store_from_srp_book", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("DELETE", `/api/v1.0/RetailPricing/${args.bookId}/book/assignCustomers`, { body: { CustomerIds: [args.storeId] }, allowMutation: true });
    });
    register(server, "harbor_publish_srp_book", "Publish (set LIVE) an SRP price book. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        bookId: z.string()
    }, async (args) => {
        const guard = guardMutation("harbor_publish_srp_book", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("PUT", `/api/v1.0/RetailPricing/${args.bookId}/book/status`, { body: { Status: "LIVE" }, allowMutation: true });
    });
    // ── Account mutations ─────────────────────────────────────────────────────
    register(server, "harbor_update_contact_info", "Update user contact/profile metadata. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...confirmArg,
        fields: z.record(z.string(), z.unknown()).describe("User metadata fields to update (e.g. phone, email, name).")
    }, async (args) => {
        const guard = guardMutation("harbor_update_contact_info", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = getSession(args.sessionKey);
        const authError = session.requireAuth();
        if (authError)
            return authError;
        if (!user(session))
            return { success: false, error: { code: "USER_ID_REQUIRED", message: "Set userId via harbor_set_access_token.", retryable: false } };
        return session.request("PUT", `/api/v1.0/User/${encodeURIComponent(user(session))}/updateUserMetadata`, { body: args.fields, allowMutation: true });
    });
    register(server, "harbor_change_password", "Trigger a password reset for the current user. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...confirmArg }, async (args) => {
        const guard = guardMutation("harbor_change_password", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = getSession(args.sessionKey);
        const authError = session.requireAuth();
        if (authError)
            return authError;
        if (!user(session))
            return { success: false, error: { code: "USER_ID_REQUIRED", message: "Set userId via harbor_set_access_token.", retryable: false } };
        return session.request("POST", `/api/v1.0/User/${encodeURIComponent(user(session))}/reset_password`, { body: {}, allowMutation: true });
    });
    // ── Display tags / export ─────────────────────────────────────────────────
    register(server, "harbor_get_display_tag_queue", "Get items queued for display tag printing from an open order. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        orderId: z.string()
    }, async (args) => {
        const guard = guardMutation("harbor_get_display_tag_queue", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("POST", `/api/v1.0/OpenOrders/${customer(session)}/${args.orderId}/getorderlines`, { body: { filterByIncludeTags: true }, allowMutation: true });
    });
    register(server, "harbor_export_display_tags", "Export display tags as an Excel report for an open order. Requires HARBOR_ENABLE_LIVE_MUTATIONS=true and confirm:true.", { ...sessionArgs, ...customerArg, ...confirmArg,
        orderId: z.string(),
        fileType: z.enum(["xlsx", "csv"]).default("xlsx")
    }, async (args) => {
        const guard = guardMutation("harbor_export_display_tags", args.confirm, args.sessionKey);
        if (guard)
            return guard;
        const session = sessionFrom(args);
        return session.request("GET", `/api/v1.0/Report/${customer(session)}/shoppinglistorderguidereport`, { params: { reportExportFileType: args.fileType, documentId: args.orderId }, allowMutation: true });
    });
}
//# sourceMappingURL=tools.js.map