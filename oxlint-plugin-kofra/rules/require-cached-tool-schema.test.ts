import { assert } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("kofra/require-cached-tool-schema");

rule.invalid(
  "rejects a workspace schema built during registration",
  `function register(server) {
    server.registerTool("usage_current", { inputSchema: z.strictObject({}) }, run);
  }`,
  (output) => assert.match(output, /cacheToolSchema.*module scope/),
);

rule.invalid(
  "rejects a cache created for each server even with satisfies",
  `function register(server) {
    const inputSchema = cacheToolSchema(paging) satisfies StandardSchemaWithJSON;
    server.registerTool("buckets_list", { inputSchema }, run);
  }`,
);

rule.invalid(
  "checks both branches of a per-server schema choice",
  `function register(server, workspace) {
    const inputSchema = workspace ? cacheToolSchema(strict) : cacheToolSchema(publicInput);
    server.registerTool("docs_read", { inputSchema }, run);
  }`,
  (output) => assert.equal(output.match(/require-cached-tool-schema/g)?.length, 2),
);

rule.invalid(
  "checks a conditional spread and the default still used on one branch",
  `const defaults = { inputSchema: z.object({}) };
  function register(server, workspace) {
    server.registerTool("docs_read", {
      ...defaults,
      ...(workspace ? {} : { inputSchema: cacheToolSchema(publicInput) }),
    }, run);
  }`,
  (output) => assert.equal(output.match(/require-cached-tool-schema/g)?.length, 2),
);

rule.invalid(
  "checks a guarded spread without losing the fallback",
  `const defaults = { inputSchema: z.object({}) };
  function register(server, workspace) {
    server.registerTool("docs_read", {
      ...defaults,
      ...(!workspace && { inputSchema: cacheToolSchema(publicInput) }),
    }, run);
  }`,
  (output) => assert.equal(output.match(/require-cached-tool-schema/g)?.length, 2),
);

rule.invalid(
  "rejects a local cache narrowed by a guarded spread",
  `function register(server, workspace) {
    const publicInput = !workspace && cacheToolSchema(readInput);
    server.registerTool("docs_read", {
      ...(publicInput && { inputSchema: publicInput }),
    }, run);
  }`,
);

rule.invalid(
  "rejects an alias of a guarded per-server cache",
  `function register(server, workspace) {
    const prepared = !workspace && cacheToolSchema(readInput);
    const publicInput = prepared;
    server.registerTool("docs_read", {
      ...(publicInput && { inputSchema: publicInput }),
    }, run);
  }`,
);

rule.invalid(
  "keeps the schema selected by the opposite guard",
  `const details = { inputSchema: z.object({}) };
  const shared = { inputSchema: cacheToolSchema(readInput) };
  function register(server, workspace) {
    server.registerTool("docs_read", {
      ...(!workspace && details),
      ...(workspace && shared),
    }, run);
  }`,
);

rule.invalid(
  "rejects an uncached docs output in shared options",
  `const readOutput = z.object({});
  const schemas = { outputSchema: readOutput };
  server.registerTool("docs_read", { ...schemas }, run);`,
);

rule.valid(
  "allows a renamed import shared across both paths of a guarded spread",
  `import { cacheToolSchema as sharedSchema } from "./tool-schema";
  const defaults = { inputSchema: sharedSchema(readInput) };
  const strict = { inputSchema: sharedSchema(strictInput) };
  function register(server, workspace) {
    server.registerTool("docs_read", { ...defaults, ...(workspace && strict) }, run);
  }`,
);

rule.valid(
  "allows a namespace import and a choice between shared caches",
  `import * as schemas from "./tool-schema";
  const strict = schemas.cacheToolSchema(strictInput);
  const shared = schemas.cacheToolSchema(publicInput);
  const outputSchema = schemas.cacheToolSchema(readOutput);
  function register(server, workspace) {
    server.registerTool("docs_read", { inputSchema: workspace ? strict : shared, outputSchema }, run);
  }`,
);

rule.valid(
  "checks only the final schema after spreads",
  `const inputSchema = cacheToolSchema(readInput);
  const defaults = { inputSchema: z.object({}) };
  const shared = { inputSchema };
  server.registerTool("docs_read", { ...defaults, inputSchema }, run);
  server.registerTool("docs_search", { ...defaults, ...shared }, run);`,
);

rule.valid(
  "allows an alias of a guarded shared cache",
  `const shared = cacheToolSchema(readInput);
  function register(server, workspace) {
    const prepared = !workspace && shared;
    const publicInput = prepared;
    server.registerTool("docs_read", {
      ...(publicInput && { inputSchema: publicInput }),
    }, run);
  }`,
);

rule.valid(
  "allows a final options alias to override a guarded schema",
  `const details = { inputSchema: z.object({}) };
  const shared = { inputSchema: cacheToolSchema(readInput) };
  const defaults = shared;
  function register(server, workspace) {
    server.registerTool("docs_read", { ...(!workspace && details), ...defaults }, run);
  }`,
);

rule.valid(
  "checks only the last schema under the same guard",
  `const details = { inputSchema: z.object({}) };
  const shared = { inputSchema: cacheToolSchema(readInput) };
  function register(server, workspace) {
    server.registerTool("docs_read", {
      ...shared,
      ...(!workspace && details),
      ...(!workspace && shared),
    }, run);
  }`,
);

rule.valid(
  "allows shared caches and ignores unrelated schema fields",
  `const inputSchema = cacheToolSchema(z.strictObject({}));
  const schemas = { outputSchema: cacheToolSchema(readOutput) };
  function register(server) {
    server.registerTool("docs_read", { inputSchema, ...schemas }, run);
    return { inputSchema: JSON.parse(text) };
  }`,
);

rule.valid(
  "uses the spread guard to select the shared schema",
  `const shared = cacheToolSchema(readInput);
  const raw = z.object({});
  function register(server, workspace) {
    const prepared = workspace ? shared : raw;
    const active = prepared;
    server.registerTool("docs_read", {
      inputSchema: shared, ...(workspace && { inputSchema: active }),
    }, run);
  }`,
);

rule.valid(
  "ignores the choice replaced by a later guarded spread",
  `const shared = { inputSchema: cacheToolSchema(readInput) };
  const raw = z.object({});
  function register(server, workspace) {
    const prepared = workspace ? raw : shared.inputSchema;
    const active = prepared;
    server.registerTool("docs_read", { inputSchema: active, ...(workspace && shared) }, run);
  }`,
);

rule.valid(
  "allows a module cache built through a constant helper alias",
  `import { cacheToolSchema } from "./tool-schema";
  const prepare = cacheToolSchema;
  const shared = prepare(readInput);
  function register(server) {
    const inputSchema = shared;
    server.registerTool("docs_read", { inputSchema }, run);
  }`,
);

rule.invalid(
  "checks a local schema before a logical OR fallback",
  `const shared = cacheToolSchema(readInput);
  function register(server, workspace) {
    const active = !workspace && cacheToolSchema(readInput);
    server.registerTool("docs_read", { inputSchema: active || shared }, run);
  }`,
);

rule.invalid(
  "checks a local schema before a nullish fallback",
  `const shared = cacheToolSchema(readInput);
  function register(server, workspace) {
    const active = workspace ? undefined : cacheToolSchema(readInput);
    server.registerTool("docs_read", { inputSchema: active ?? shared }, run);
  }`,
);

rule.valid(
  "skips a fallback when the spread guard guarantees the shared schema",
  `const shared = cacheToolSchema(readInput);
  function register(server, workspace) {
    const active = workspace && shared;
    server.registerTool("docs_read", {
      inputSchema: shared, ...(workspace && { inputSchema: active || cacheToolSchema(readInput) }),
    }, run);
  }`,
);

rule.invalid(
  "checks a fallback that still supplies a schema",
  `const shared = cacheToolSchema(readInput);
  function register(server, workspace) {
    const active = workspace ? shared : undefined;
    server.registerTool("docs_read", { inputSchema: active ?? cacheToolSchema(readInput) }, run);
  }`,
);
