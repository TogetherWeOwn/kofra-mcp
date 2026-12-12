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
  "rejects an uncached docs output in shared options",
  `const readOutput = z.object({});
  const schemas = { outputSchema: readOutput };
  server.registerTool("docs_read", { ...schemas }, run);`,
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
