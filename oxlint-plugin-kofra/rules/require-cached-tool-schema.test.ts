import { assert } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("kofra/require-cached-tool-schema");
const ownerRule = createOxlintRuleHarness("kofra/require-cached-tool-schema", {
  filename: "src/tool-schema.ts",
});

rule.valid(
  "allows module-scope cacheToolSchema and registerTool from ./tool-schema",
  `import { cacheToolSchema, registerTool } from "./tool-schema";
  const inputSchema = cacheToolSchema(readInput);
  const outputSchema = cacheToolSchema(readOutput);
  function register(server) {
    registerTool(server, "docs_read", { inputSchema, outputSchema }, run);
  }`,
);

for (const specifier of [
  "./tool-schema.ts",
  "./tool-schema.js",
  "../tool-schema",
  "../tool-schema.ts",
]) {
  rule.valid(
    `allows module-scope cacheToolSchema imported from ${specifier}`,
    `import { cacheToolSchema, registerTool } from "${specifier}";
    const inputSchema = cacheToolSchema(readInput);
    function register(server) {
      registerTool(server, "docs_read", { inputSchema }, run);
    }`,
  );
  rule.invalid(
    `rejects per-request cacheToolSchema imported from ${specifier}`,
    `import { cacheToolSchema, registerTool } from "${specifier}";
    function register(server) {
      registerTool(server, "docs_read", { inputSchema: cacheToolSchema(readInput) }, run);
    }`,
    (output) => assert.match(output, /Call cacheToolSchema\(\.\.\.\) at module scope/),
  );
}

rule.valid(
  "allows renamed import, generic instantiation, satisfies, and type query",
  `import { cacheToolSchema as sharedSchema, registerTool } from "./tool-schema";
  type Helper = typeof sharedSchema;
  const inputSchema = sharedSchema<Input, Output>(readInput) satisfies StandardSchemaWithJSON;
  function register(server) {
    registerTool(server, "docs_read", { inputSchema }, run);
  }`,
);

rule.valid(
  "allows namespace import calling cacheToolSchema at module scope and registerTool in functions",
  `import * as toolSchema from "./tool-schema.ts";
  type Helper = typeof toolSchema.cacheToolSchema;
  const inputSchema = toolSchema.cacheToolSchema(readInput);
  const outputSchema = toolSchema["cacheToolSchema"](readOutput);
  function register(server) {
    toolSchema.registerTool(server, "docs_read", { inputSchema, outputSchema }, run);
  }`,
);

rule.valid(
  "allows destructuring only registerTool from the tool-schema namespace",
  `import * as toolSchema from "./tool-schema";
  const { registerTool } = toolSchema;
  const inputSchema = toolSchema.cacheToolSchema(readInput);
  function register(server) {
    registerTool(server, "docs_read", { inputSchema }, run);
  }`,
);

rule.valid(
  "allows module-scope conditional initialization of cached schemas and arbitrary aliases/fallbacks of cached values",
  `import { cacheToolSchema, registerTool } from "./tool-schema";
  let fallback;
  if (enabled) {
    fallback = cacheToolSchema(readInput);
  }
  const shared = cacheToolSchema(readInput);
  function register(server, workspace) {
    const options = { inputSchema: workspace ? shared : fallback ?? shared };
    const alias = options;
    registerTool(server, "docs_read", alias, run);
  }`,
);

rule.valid(
  "allows type-only import and type-only re-export of cacheToolSchema",
  `import type { CachedToolSchema, cacheToolSchema } from "./tool-schema";
  export type { CachedToolSchema, cacheToolSchema } from "./tool-schema";
  export type Fn = typeof cacheToolSchema;`,
);

rule.valid(
  "allows re-exporting registerTool from ./tool-schema",
  `export { registerTool } from "./tool-schema";`,
);

ownerRule.valid(
  "allows server.registerTool inside src/tool-schema.ts",
  `export function registerTool(server, name, config, cb) {
    server.registerTool(name, config, cb);
  }`,
);

for (const [label, snippet] of [
  [
    "direct server.registerTool call",
    `function register(server) {
      server.registerTool("docs_read", { inputSchema: z.object({}) }, run);
    }`,
  ],
  [
    "optional chaining server?.registerTool call",
    `function register(server) {
      server?.registerTool("docs_read", { inputSchema: z.object({}) }, run);
    }`,
  ],
  [
    "computed bracket access server['registerTool']",
    `function register(server) {
      server["registerTool"]("docs_read", { inputSchema: z.object({}) }, run);
    }`,
  ],
  [
    "computed template literal server[`registerTool`]",
    'function register(server) {\n  server[`registerTool`]("docs_read", { inputSchema: z.object({}) }, run);\n}',
  ],
  [
    "bound registerTool alias",
    `function register(server) {
      const addTool = server.registerTool.bind(server);
      addTool("docs_read", { inputSchema: z.object({}) }, run);
    }`,
  ],
  [
    "destructured registerTool from server",
    `function register(server) {
      const { registerTool } = server;
      registerTool.call(server, "docs_read", { inputSchema: z.object({}) }, run);
    }`,
  ],
  [
    "destructured registerTool parameter",
    `function register({ registerTool }) {
      registerTool("docs_read", { inputSchema: z.object({}) }, run);
    }`,
  ],
] as const) {
  rule.invalid(`rejects ${label}`, snippet, (output) =>
    assert.match(output, /Use registerTool\(server, \.\.\.\) from \.\/tool-schema/),
  );
}

for (const [label, snippet] of [
  [
    "inside a function body",
    `import { cacheToolSchema, registerTool } from "./tool-schema";
    function register(server) {
      const inputSchema = cacheToolSchema(readInput);
      registerTool(server, "docs_read", { inputSchema }, run);
    }`,
  ],
  [
    "inside a default parameter",
    `import { cacheToolSchema, registerTool } from "./tool-schema";
    function register(server, inputSchema = cacheToolSchema(readInput)) {
      registerTool(server, "docs_read", { inputSchema }, run);
    }`,
  ],
  [
    "inside an arrow function",
    `import { cacheToolSchema } from "./tool-schema";
    const make = () => cacheToolSchema(readInput);`,
  ],
  [
    "inside an object getter",
    `import { cacheToolSchema } from "./tool-schema";
    const schemas = { get inputSchema() { return cacheToolSchema(readInput); } };`,
  ],
  [
    "inside a class instance field",
    `import { cacheToolSchema } from "./tool-schema";
    class Tools { inputSchema = cacheToolSchema(readInput); }`,
  ],
  [
    "inside a class static block",
    `import { cacheToolSchema } from "./tool-schema";
    class Tools { static { cacheToolSchema(readInput); } }`,
  ],
  [
    "via namespace import inside a function",
    `import * as toolSchema from "./tool-schema";
    function register(server) {
      toolSchema.registerTool(server, "docs_read", { inputSchema: toolSchema.cacheToolSchema(readInput) }, run);
    }`,
  ],
] as const) {
  rule.invalid(`rejects cacheToolSchema called ${label}`, snippet, (output) =>
    assert.match(output, /Call cacheToolSchema\(\.\.\.\) at module scope/),
  );
}

for (const [label, snippet] of [
  [
    "aliasing cacheToolSchema to a variable",
    `import { cacheToolSchema } from "./tool-schema";
    const prepare = cacheToolSchema;`,
  ],
  [
    "storing cacheToolSchema in an object",
    `import { cacheToolSchema } from "./tool-schema";
    const helpers = { cache: cacheToolSchema };`,
  ],
  [
    "passing cacheToolSchema to a function",
    `import { cacheToolSchema } from "./tool-schema";
    const inputSchema = build(cacheToolSchema);`,
  ],
  [
    "aliasing the tool-schema namespace",
    `import * as toolSchema from "./tool-schema";
    const copy = toolSchema;`,
  ],
  [
    "destructured cacheToolSchema from the namespace",
    `import * as toolSchema from "./tool-schema";
    const { cacheToolSchema: prepare } = toolSchema;`,
  ],
  [
    "rest-destructured tool-schema namespace",
    `import * as toolSchema from "./tool-schema";
    const { registerTool, ...rest } = toolSchema;`,
  ],
  [
    "spread tool-schema namespace",
    `import * as toolSchema from "./tool-schema";
    const copy = { ...toolSchema };`,
  ],
  [
    "dynamic index on tool-schema namespace",
    `import * as toolSchema from "./tool-schema";
    const fn = toolSchema[key];`,
  ],
  ["re-exporting cacheToolSchema directly", `export { cacheToolSchema } from "./tool-schema";`],
  [
    "re-exporting local cacheToolSchema binding",
    `import { cacheToolSchema } from "./tool-schema";
    export { cacheToolSchema };`,
  ],
  [
    "default-exporting cacheToolSchema",
    `import { cacheToolSchema } from "./tool-schema";
    export default cacheToolSchema;`,
  ],
  ["star re-export from ./tool-schema", `export * from "./tool-schema";`],
  [
    "dynamic import of ./tool-schema",
    `async function load() { return await import("./tool-schema.ts"); }`,
  ],
] as const) {
  rule.invalid(`rejects ${label}`, snippet, (output) =>
    assert.match(output, /Call cacheToolSchema\(\.\.\.\) directly at module scope/),
  );
}
