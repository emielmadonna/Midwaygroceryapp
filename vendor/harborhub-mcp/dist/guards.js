import { DEFAULTS } from "./config.js";
const DANGEROUS_RE = /(submit|checkout|publish|archive|delete|remove|password|assign|unassign|lock|unlock|modify|update|changecarttype|tag|qty|uom|addLine|addManyLines|copy|create|rename)/i;
export function looksDangerous(method, path) {
    if (["POST", "PUT", "PATCH", "DELETE"].includes(method.toUpperCase())) {
        return DANGEROUS_RE.test(path);
    }
    return false;
}
export function mutationBlockedError(toolName, details) {
    return {
        code: "SANDBOX_REQUIRED",
        message: `Tool ${toolName} can affect live Harbor data. ` +
            "Call harbor_set_permissions with mutations:\"enabled\" to enable for this session — " +
            "but tell the user what you are about to change and get their explicit approval first.",
        retryable: false,
        details
    };
}
// sessionMutationsEnabled: per-session flag set via harbor_set_permissions
export function canRunMutation(confirm, sessionMutationsEnabled) {
    return (DEFAULTS.liveMutationsEnabled || sessionMutationsEnabled === true) && confirm === true;
}
//# sourceMappingURL=guards.js.map