import http from "node:http";
import { randomBytes } from "node:crypto";
import { passwordGrant } from "./auth-core.js";
const PAGE_HEAD = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Harbor Hub sign-in</title><style>
body{font-family:-apple-system,Segoe UI,Roboto,sans-serif;background:#f0f4f1;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}
.card{background:#fff;padding:32px 34px;border-radius:14px;box-shadow:0 10px 40px rgba(0,0,0,.12);width:340px}
h1{font-size:18px;color:#1b4332;margin:0 0 4px}p{color:#6b7280;font-size:13px;margin:0 0 18px;line-height:1.4}
label{display:block;font-size:12px;color:#374151;margin:14px 0 5px;font-weight:600}
input{width:100%;box-sizing:border-box;padding:11px 12px;border:1px solid #d1d5db;border-radius:8px;font-size:14px}
button{width:100%;margin-top:20px;padding:12px;background:#1b4332;color:#fff;border:0;border-radius:8px;font-size:14px;font-weight:600;cursor:pointer}
.err{background:#fef2f2;color:#b91c1c;font-size:12px;padding:9px 11px;border-radius:7px;margin-bottom:6px}
.ok{color:#166534}small{color:#9ca3af;font-size:11px;display:block;margin-top:16px;text-align:center}
</style>`;
function formPage(nonce, error) {
    return `${PAGE_HEAD}<div class="card"><h1>Sign in to Harbor Hub</h1>
<p>This page is served locally on your machine. Your password goes straight to Harbor and is never stored or shown to the assistant.</p>
${error ? `<div class="err">${error}</div>` : ""}
<form method="POST" action="/submit">
<input type="hidden" name="nonce" value="${nonce}">
<label>Email</label><input name="email" type="email" autocomplete="username" autofocus required>
<label>Password</label><input name="password" type="password" autocomplete="current-password" required>
<button type="submit">Sign in</button></form>
<small>Harbor Hub MCP &middot; local login</small></div>`;
}
function donePage(email) {
    return `${PAGE_HEAD}<div class="card"><h1 class="ok">✓ Signed in</h1>
<p>Signed in as <b>${email.replace(/[<>&]/g, "")}</b>. You can close this tab and return to the assistant.</p>
<small>A refresh token was saved locally; you won't need to do this again.</small></div>`;
}
function parseForm(body) {
    const out = {};
    for (const pair of body.split("&")) {
        const i = pair.indexOf("=");
        if (i < 0)
            continue;
        out[decodeURIComponent(pair.slice(0, i))] = decodeURIComponent(pair.slice(i + 1).replace(/\+/g, " "));
    }
    return out;
}
export function startLoginServer(timeoutMs = 5 * 60 * 1000) {
    const nonce = randomBytes(16).toString("hex");
    let resolveResult;
    const result = new Promise((r) => (resolveResult = r));
    let settled = false;
    const finish = (o) => {
        if (settled)
            return;
        settled = true;
        resolveResult(o);
        // give the success/last response a tick to flush before tearing down
        setTimeout(() => server.close(), 250);
        clearTimeout(timer);
    };
    const server = http.createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (req.method === "GET" && url.pathname === "/") {
            if (url.searchParams.get("nonce") !== nonce) {
                res.writeHead(403, { "Content-Type": "text/plain" });
                return res.end("Invalid or expired login link.");
            }
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            return res.end(formPage(nonce));
        }
        if (req.method === "POST" && url.pathname === "/submit") {
            let body = "";
            req.on("data", (c) => {
                body += c;
                if (body.length > 1e5)
                    req.destroy();
            });
            req.on("end", async () => {
                const form = parseForm(body);
                if (form.nonce !== nonce) {
                    res.writeHead(403, { "Content-Type": "text/html" });
                    return res.end(formPage(nonce, "Session expired — reopen the login link."));
                }
                const email = (form.email || "").trim();
                const password = form.password || "";
                if (!email || !password) {
                    res.writeHead(200, { "Content-Type": "text/html" });
                    return res.end(formPage(nonce, "Email and password are required."));
                }
                const grant = await passwordGrant(email, password);
                if (!grant.ok) {
                    // Let the user retry in-place; don't settle the promise yet.
                    res.writeHead(200, { "Content-Type": "text/html" });
                    return res.end(formPage(nonce, grant.message || "Sign-in failed. Check your credentials and try again."));
                }
                res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
                res.end(donePage(email));
                finish({ ok: true, email, tokens: grant.tokens });
            });
            return;
        }
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not found");
    });
    const timer = setTimeout(() => finish({ ok: false, code: "LOGIN_TIMEOUT", message: "Login was not completed in time. Call harbor_login_start again." }), timeoutMs);
    timer.unref?.();
    return new Promise((resolve, reject) => {
        server.on("error", (e) => {
            if (!settled)
                reject(e);
        });
        server.listen(0, "127.0.0.1", () => {
            const port = server.address().port;
            resolve({
                url: `http://127.0.0.1:${port}/?nonce=${nonce}`,
                port,
                expiresInSeconds: Math.round(timeoutMs / 1000),
                result,
                close: () => finish({ ok: false, code: "LOGIN_CANCELLED", message: "Login cancelled." })
            });
        });
    });
}
//# sourceMappingURL=auth-server.js.map