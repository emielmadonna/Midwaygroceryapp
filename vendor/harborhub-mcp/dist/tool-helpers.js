import { z } from "zod";
import { getSession } from "./session.js";
export const sessionArgs = {
    sessionKey: z.string().default("default").describe("MCP client session key. Defaults to 'default'.")
};
export const confirmArg = {
    confirm: z.boolean().optional().describe("Required true for live mutations when enabled.")
};
export const dryRunArg = {
    dryRun: z
        .boolean()
        .optional()
        .describe("Preview only. Runs all validation and returns the exact request that would be sent plus its projected impact, without changing anything and without requiring confirm/mutations-enabled.")
};
export const customerArg = {
    customerId: z.string().optional().describe("Harbor customer/store id. Defaults to active session customer.")
};
export function jsonContent(result) {
    return {
        content: [
            {
                type: "text",
                text: JSON.stringify(result, null, 2)
            }
        ]
    };
}
export function sessionFrom(args) {
    const session = getSession(args.sessionKey ?? "default");
    if (args.customerId) {
        session.customerId = args.customerId;
        session.storeId = args.customerId;
        session.accountNumber = args.customerId;
    }
    return session;
}
export function ok(data) {
    return { success: true, data };
}
export function unconfirmedEndpoint(toolName, notes) {
    return {
        success: false,
        error: {
            code: "UNCONFIRMED_ENDPOINT",
            message: `${toolName} is part of the intended MCP surface but its live endpoint was not safely confirmed in Phase 1.`,
            retryable: false,
            details: notes
        }
    };
}
export function guarded(toolName, details) {
    return {
        success: false,
        error: {
            code: "SANDBOX_REQUIRED",
            message: `${toolName} can mutate live Harbor data. It is intentionally disabled until captured/tested against a sandbox or explicitly enabled.`,
            retryable: false,
            details
        }
    };
}
export function buildItemFilter(input) {
    const parts = [
        "(not (ItemStatus in ('Discontinued','AvailableSoon')))",
        "(BlanketOrdersOnly ne true)",
        "(IsNonStockItem eq false)"
    ];
    if (input?.authorization === "authorized")
        parts.push("(Authorized eq true)");
    if (input?.authorization === "unauthorized")
        parts.push("(Authorized eq false)");
    if (input?.categoryIds?.length) {
        parts.push(`(${input.categoryIds.map((id) => `CategoryCode eq '${id}'`).join(" or ")})`);
    }
    if (input?.brandIds?.length) {
        parts.push(`(${input.brandIds.map((id) => `BrandName eq '${id}'`).join(" or ")})`);
    }
    if (input?.itemDetails?.includes("new_items"))
        parts.push("(IsNewItem eq true)");
    if (input?.itemDetails?.includes("top_25"))
        parts.push("(Top25Rank ne null)");
    if (input?.availability?.includes("hide_out_of_stock"))
        parts.push("(Available eq true)");
    if (input?.availability?.includes("show_discontinued")) {
        return parts.filter((part) => !part.includes("Discontinued")).join(" and ");
    }
    return `(${parts.join(" and ")})`;
}
//# sourceMappingURL=tool-helpers.js.map