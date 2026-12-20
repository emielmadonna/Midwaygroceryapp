import { readFileSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
// Where the long-lived refresh token (and last access token) are cached so the
// server stays authenticated headlessly after a single login. The PASSWORD IS
// NEVER STORED — only tokens. File is written 0600 in a 0700 dir.
export function credentialsFilePath() {
    return (process.env.HARBOR_CREDENTIALS_FILE ||
        path.join(homedir(), ".harborhub", "credentials.json"));
}
// Set HARBOR_CREDENTIALS_DISABLED=true to keep tokens in-memory only (used by
// tests and by anyone who doesn't want a token cache on disk).
function disabled() {
    return process.env.HARBOR_CREDENTIALS_DISABLED === "true";
}
export function loadCredentials() {
    if (disabled())
        return null;
    try {
        const raw = readFileSync(credentialsFilePath(), "utf8");
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === "object" ? parsed : null;
    }
    catch {
        return null;
    }
}
export function saveCredentials(creds) {
    if (disabled())
        return;
    const file = credentialsFilePath();
    const dir = path.dirname(file);
    try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    catch { /* dir may already exist */ }
    const existing = loadCredentials() ?? {};
    const merged = { ...existing, ...creds, savedAt: new Date().toISOString() };
    writeFileSync(file, JSON.stringify(merged, null, 2), { mode: 0o600 });
    try {
        chmodSync(file, 0o600);
    }
    catch { /* best-effort on platforms without POSIX perms */ }
}
export function clearCredentials() {
    try {
        writeFileSync(credentialsFilePath(), JSON.stringify({}, null, 2), { mode: 0o600 });
    }
    catch { /* nothing to clear */ }
}
//# sourceMappingURL=credentials-store.js.map