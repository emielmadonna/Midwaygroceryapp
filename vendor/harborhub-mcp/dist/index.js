#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerHarborTools } from "./tools.js";
import { VERSION } from "./version.js";
export function createServer() {
    const server = new McpServer({
        name: "harborhub-mcp",
        version: VERSION
    });
    registerHarborTools(server);
    return server;
}
async function main() {
    const server = createServer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
}
// Run main() when this file is the entry point. Resolve symlinks first so it
// also fires when launched via the npx/npm bin symlink (node_modules/.bin),
// where process.argv[1] is the symlink rather than the real file path.
function isEntryPoint() {
    if (!process.argv[1])
        return false;
    try {
        return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
    }
    catch {
        return false;
    }
}
if (isEntryPoint()) {
    main().catch((error) => {
        console.error("Harbor Hub MCP server failed to start:", error);
        process.exit(1);
    });
}
//# sourceMappingURL=index.js.map