import test from 'node:test';
import assert from 'node:assert/strict';

import { createToolRegistry } from '../src/lib/tool-registry.js';
import { registerCoreTools } from '../src/lib/registered-tools.js';
import { registerCommandCenterTools } from '../src/lib/command-center-tools.js';
import { registerXeroTools } from '../src/lib/xero-tools.js';
import { registerQuickBooksTools } from '../src/lib/quickbooks-tools.js';
import { registerSiteTools } from '../src/lib/site-tools.js';
import { toResponsesTool, isReasoningModel } from '../src/lib/ai-providers/openai-provider.js';

// Every tool the assistant is given goes to OpenAI on every turn. One bad
// schema fails the whole request, so validate them all here.
function buildFullRegistry() {
  const registry = createToolRegistry();
  const stub = new Proxy({}, { get: () => async () => ({}) });
  registerCoreTools(registry, { store: stub });
  registerCommandCenterTools(registry, { commandCenter: stub });
  registerXeroTools(registry, { xeroService: stub, env: {} });
  registerQuickBooksTools(registry, { quickbooksService: stub, env: {} });
  registerSiteTools(registry, { siteService: stub });
  return registry;
}

const owner = { id: 'owner', role: 'owner', scopes: ['read', 'write', 'admin'] };
const permissiveStore = { flags: () => ({}), requireFeature() {} };

function checkSchema(schema, path, problems) {
  if (!schema || typeof schema !== 'object') {
    problems.push(`${path}: schema is not an object`);
    return;
  }
  const types = [].concat(schema.type ?? []);
  if (types.includes('object')) {
    if (schema.properties && typeof schema.properties !== 'object') problems.push(`${path}: properties must be an object`);
    for (const key of schema.required ?? []) {
      if (!schema.properties || !(key in schema.properties)) problems.push(`${path}: required "${key}" is not a property`);
    }
    for (const [key, child] of Object.entries(schema.properties ?? {})) checkSchema(child, `${path}.${key}`, problems);
  }
  if (types.includes('array')) {
    if (!schema.items) problems.push(`${path}: array without items`);
    else checkSchema(schema.items, `${path}[]`, problems);
  }
  if (schema.enum && (!Array.isArray(schema.enum) || schema.enum.length === 0)) problems.push(`${path}: empty enum`);
}

test('every assistant tool serializes to a valid, non-strict Responses function', () => {
  const registry = buildFullRegistry();
  const tools = registry.list({ actor: owner, store: permissiveStore });
  assert.ok(tools.length >= 50, `expected the full tool set, got ${tools.length}`);
  const names = new Set();
  const problems = [];
  for (const tool of tools) {
    const fn = toResponsesTool(tool);
    assert.equal(fn.type, 'function');
    assert.equal(fn.strict, false, `${tool.name} must opt out of strict mode`);
    assert.match(fn.name, /^[a-zA-Z0-9_-]{1,64}$/, `${tool.name} has an invalid function name`);
    assert.ok(!names.has(fn.name), `duplicate tool ${fn.name}`);
    names.add(fn.name);
    assert.ok(fn.description && fn.description.length <= 1024, `${tool.name} needs a description under 1024 chars`);
    assert.equal(fn.parameters.type, 'object', `${tool.name} parameters must be an object schema`);
    checkSchema(fn.parameters, tool.name, problems);
  }
  assert.deepEqual(problems, []);
  // The whole payload has to stay JSON-serializable.
  assert.doesNotThrow(() => JSON.stringify(tools.map(toResponsesTool)));
});

test('reasoning-model detection drives temperature vs reasoning params', () => {
  for (const model of ['gpt-5.6-terra', 'gpt-5', 'gpt-5-mini', 'gpt-5.1', 'o3', 'o4-mini']) {
    assert.equal(isReasoningModel(model), true, model);
  }
  for (const model of ['gpt-4.1', 'gpt-4o', 'gpt-5-chat-latest', '']) {
    assert.equal(isReasoningModel(model), false, model);
  }
});
