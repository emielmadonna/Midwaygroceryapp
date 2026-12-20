import { DEFAULTS } from "./config.js";
// offline_access makes Auth0 return a refresh_token, so the password is used at
// most ONCE and every later token is minted from the refresh token — headless,
// no browser, no agent ever in the password path.
export const HARBOR_SCOPE = "openid email profile offline_access APP:APIEXPLORER SHOPPINGLISTS:READ SHOPPINGLISTS:SHOP SHOPPINGLISTS:COPYTONEW SHOPPINGLISTS:RESEQLIST SHOPPINGLISTS:CREATE SHOPPINGLISTS:UPDATE SHOPPINGLISTS:DELETE SHOPPINGLISTS:CREATELINE SHOPPINGLISTS:UPDATELINE SHOPPINGLISTS:DELETELINE SHOPPINGLISTS:REPRICE SHOPPINGCARTS:SUBMITFORAPPROVAL ITEMS:READ ITEMHISTORY:READ CUSTOMERS:READ SHOPPINGCARTS:READ SHOPPINGCARTS:MODIFY SHOPPINGCARTS:SUBMITRETURNORDER SHOPPINGCARTS:SUBMITSALESORDER SHOPPINGCARTS:SUBMITTAGORDER SHOPPINGCARTS:CHANGECARTTYPE SHOPPINGCARTS:RESETPROGRESS CATEGORIES:CREATE CATEGORIES:READ CATEGORIES:UPDATE CATEGORIES:DELETE CUSTOMERS:READALL CUSTOMERS:WRITEPREFS BLANKETORDER:READ RETURNORDER:READ SALESORDER:READ SALESORDER:MODIFY PRICEINQUIRY:REQUEST BRANDS:READ TAGS:READ USERACCOUNTS:SCOPES ITEMAUTH:READ ITEMAUTH:SETRULE AuthorizedForUser AuthorizedForCustomer AuthorizedToModifyScopeForUser COMMENTS:READ ORDERHISTORY:READ RETURNORDER:MODIFY RETAILPRICING:READ RETAILPRICING:UPDATE ITEMAUTH:MODIFYBOOK BLANKETORDER:MODIFY USERACCOUNTS:UPDATE ITEM:QTYONHAND ITEM:ALLQTYONHAND ITEM:PURCHASINGINFO POWERBI:READ ITEMCHIP:TOBEDISC RETAILPDF:READ";
function tokenUrl() {
    return `https://${DEFAULTS.authDomain}/oauth/token`;
}
function subFromJwt(accessToken) {
    try {
        const payload = JSON.parse(Buffer.from(accessToken.split(".")[1], "base64url").toString());
        return typeof payload.sub === "string" ? payload.sub : undefined;
    }
    catch {
        return undefined;
    }
}
async function exchange(body, fetchImpl = globalThis.fetch) {
    try {
        const res = await fetchImpl(tokenUrl(), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body)
        });
        const data = (await res.json().catch(() => ({})));
        if (!res.ok) {
            return {
                ok: false,
                code: data?.error === "invalid_grant" ? "AUTH_INVALID_CREDENTIALS" : "AUTH_FLOW_FAILED",
                message: data?.error_description || data?.error || `Auth0 token request failed (HTTP ${res.status}).`,
                statusCode: res.status,
                details: data
            };
        }
        if (!data || typeof data.access_token !== "string") {
            return { ok: false, code: "AUTH_RESPONSE_UNEXPECTED", message: "Auth0 response did not contain access_token.", details: data };
        }
        const expiresAt = typeof data.expires_in === "number" ? new Date(Date.now() + data.expires_in * 1000).toISOString() : undefined;
        return {
            ok: true,
            tokens: {
                accessToken: data.access_token,
                refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : undefined,
                expiresAt,
                userId: subFromJwt(data.access_token)
            }
        };
    }
    catch (e) {
        return { ok: false, code: "NETWORK_ERROR", message: e instanceof Error ? e.message : String(e) };
    }
}
/** Resource Owner Password grant. Used once (interactively, server-side) to mint
 *  the first access + refresh token. The password is never persisted. */
export function passwordGrant(email, password, fetchImpl) {
    return exchange({
        grant_type: "password",
        username: email,
        password,
        audience: DEFAULTS.authAudience,
        client_id: DEFAULTS.authClientId,
        scope: HARBOR_SCOPE
    }, fetchImpl);
}
/** Refresh-token grant. Mints a fresh access token (and possibly a rotated
 *  refresh token) with no password and no user interaction. */
export function refreshGrant(refreshToken, fetchImpl) {
    return exchange({
        grant_type: "refresh_token",
        client_id: DEFAULTS.authClientId,
        refresh_token: refreshToken
    }, fetchImpl);
}
//# sourceMappingURL=auth-core.js.map