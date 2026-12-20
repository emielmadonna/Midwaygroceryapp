// Single source of truth for the server version: read it straight from
// package.json so the MCP serverInfo and the tracked server_version can never
// drift from the published package. createRequire resolves "../package.json"
// relative to this module (src/ in dev, dist/ when published) — package.json is
// always shipped at the package root in both cases.
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const pkg = require("../package.json");
export const VERSION = pkg.version;
//# sourceMappingURL=version.js.map