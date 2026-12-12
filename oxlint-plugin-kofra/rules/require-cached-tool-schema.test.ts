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

rule.invalid(
  "checks the earlier schema when a reassigned spread no longer overrides it",
  `const shared = { inputSchema: cacheToolSchema(readInput) };
  const raw = z.object({});
  function register(server, workspace) {
    let overrides = workspace ? shared : {};
    if (workspace) overrides = {};
    server.registerTool("docs_read", {
      ...shared, ...(workspace && { inputSchema: raw }), ...overrides,
    }, run);
  }`,
);

rule.invalid(
  "checks a replacement schema under the registration guard",
  `const shared = { inputSchema: cacheToolSchema(readInput) };
  function register(server, workspace) {
    let active = workspace ? shared.inputSchema : undefined;
    if (workspace) active = cacheToolSchema(readInput);
    server.registerTool("docs_read", { ...shared, ...(workspace && { inputSchema: active }) }, run);
  }`,
);

rule.valid(
  "uses the shared schema assigned on the selected path",
  `const shared = { inputSchema: cacheToolSchema(readInput) };
  function register(server, workspace) {
    let active = workspace ? z.object({}) : undefined;
    if (workspace) { active = shared.inputSchema; }
    server.registerTool("docs_read", { inputSchema: active ?? shared.inputSchema }, run);
  }`,
);

rule.invalid(
  "rejects an alias of a local identity function named cacheToolSchema",
  `function cacheToolSchema(schema) { return schema; }
  const prepare = cacheToolSchema;
  const inputSchema = prepare(readInput);
  server.registerTool("docs_read", { inputSchema }, run);`,
);

rule.invalid(
  "rejects a helper captured after reassignment to an identity function",
  `import { cacheToolSchema as shared } from "./tool-schema";
  let cacheToolSchema = shared;
  cacheToolSchema = schema => schema;
  const prepare = cacheToolSchema;
  const inputSchema = prepare(readInput);
  server.registerTool("docs_read", { inputSchema }, run);`,
);

rule.valid(
  "keeps the original helper when an alias was captured before reassignment",
  `import { cacheToolSchema as shared } from "./tool-schema";
  let cacheToolSchema = shared;
  const prepare = cacheToolSchema;
  cacheToolSchema = schema => schema;
  const inputSchema = prepare(readInput);
  server.registerTool("docs_read", { inputSchema }, run);`,
);

rule.valid(
  "recognizes a typed cache helper through an aliased namespace",
  `import * as helpers from "./tool-schema";
  const tools = helpers;
  const prepare = (tools satisfies typeof helpers).cacheToolSchema<Input, Output>;
  const inputSchema = prepare(readInput);
  server.registerTool("docs_read", { inputSchema }, run);`,
);

rule.valid(
  "skips unreachable fallbacks on properties of shared schemas",
  `const shared = {
    inputSchema: cacheToolSchema(readInput),
    outputSchema: cacheToolSchema(readOutput),
  };
  function register(server, workspace) {
    const active = workspace ? shared.inputSchema : undefined;
    server.registerTool("docs_read", {
      ...shared,
      ...(workspace && { inputSchema: active ?? cacheToolSchema(readInput) }),
      outputSchema: shared.outputSchema || cacheToolSchema(readOutput),
    }, run);
  }`,
);

rule.invalid(
  "keeps a reachable fallback when a shared schema property is absent",
  `const shared = { inputSchema: cacheToolSchema(readInput) };
  function register(server, workspace) {
    const active = workspace ? shared.inputSchema : undefined;
    server.registerTool("docs_read", { inputSchema: active ?? cacheToolSchema(readInput) }, run);
  }`,
);

rule.valid(
  "matches a repeated definedness check on a stable parameter",
  `const shared = cacheToolSchema(readInput);
  function register(server, workspace) {
    const active = workspace !== undefined ? shared : undefined;
    server.registerTool("docs_read", {
      inputSchema: shared,
      ...(workspace !== undefined && { inputSchema: active ?? cacheToolSchema(readInput) }),
    }, run);
  }`,
);

rule.invalid(
  "does not assume successive predicate calls agree",
  `const shared = cacheToolSchema(readInput);
  function register(server, checks) {
    const enabled = () => checks.shift();
    const active = enabled() ? shared : undefined;
    server.registerTool("docs_read", {
      inputSchema: shared,
      ...(enabled() && { inputSchema: active ?? cacheToolSchema(readInput) }),
    }, run);
  }`,
);

rule.invalid(
  "rechecks a captured value after a write between predicate calls",
  `const shared = cacheToolSchema(readInput);
  function register(server, workspace) {
    let source;
    const enabled = () => source !== undefined;
    const active = enabled() ? shared : undefined;
    source = workspace;
    server.registerTool("docs_read", {
      inputSchema: shared, ...(enabled() && { inputSchema: active ?? cacheToolSchema(readInput) }),
    }, run);
  }`,
);

rule.invalid(
  "reads the previous local cache on the right of a reassignment",
  `const shared = cacheToolSchema(readInput);
  function register(server, workspace) {
    let active = cacheToolSchema(readInput);
    active = workspace ? shared : active;
    server.registerTool("docs_read", { inputSchema: active }, run);
  }`,
);

rule.invalid(
  "keeps the previous options when a spread reads its own binding",
  `const shared = { inputSchema: cacheToolSchema(readInput) };
  function register(server, workspace) {
    let options = { inputSchema: cacheToolSchema(readInput) };
    options = { ...options, ...(workspace && shared) };
    server.registerTool("docs_read", options, run);
  }`,
);

rule.invalid(
  "follows a direct property write that enables a fallback",
  `const shared = cacheToolSchema(readInput);
  function register(server, workspace) {
    const options = { inputSchema: shared };
    if (workspace) options.inputSchema = undefined;
    server.registerTool("docs_read", {
      inputSchema: options.inputSchema ?? cacheToolSchema(readInput),
    }, run);
  }`,
);

rule.valid(
  "uses the shared property assigned under the registration guard",
  `const shared = cacheToolSchema(readInput);
  function register(server, workspace) {
    const options = { inputSchema: z.object({}) };
    if (workspace) options.inputSchema = shared;
    server.registerTool("docs_read", {
      inputSchema: shared, ...(workspace && { inputSchema: options.inputSchema }),
    }, run);
  }`,
);

rule.valid(
  "excludes writes from the opposite else branch",
  `const shared = cacheToolSchema(readInput);
  function register(server, workspace) {
    let active;
    if (workspace) active = shared;
    else active = z.object({});
    server.registerTool("docs_read", {
      inputSchema: shared, ...(workspace && { inputSchema: active }),
    }, run);
  }`,
);

rule.valid(
  "keeps only the last write in a single guarded block",
  `const shared = cacheToolSchema(readInput);
  function register(server, workspace) {
    let active = shared;
    if (workspace?.origin) {
      active = z.object({});
      active = shared;
    }
    server.registerTool("docs_read", { inputSchema: active }, run);
  }`,
);

rule.valid(
  "accepts a cache initialized in a module-level block",
  `let inputSchema;
  if (enabled) { inputSchema = cacheToolSchema(readInput); }
  server.registerTool("docs_read", { inputSchema }, run);`,
);

rule.valid(
  "negates a saved Boolean consistently across selection and override",
  `const shared = { inputSchema: cacheToolSchema(readInput) };
  const raw = z.object({});
  function register(server, workspace) {
    const enabled = workspace !== undefined;
    const active = enabled ? shared.inputSchema : raw;
    server.registerTool("docs_read", { inputSchema: active, ...(!enabled && shared) }, run);
  }`,
);

rule.invalid(
  "detects a widened guard after the schema was selected",
  `const shared = cacheToolSchema(readInput);
  function register(server, workspace) {
    let enabled = workspace !== undefined;
    const active = enabled ? shared : z.object({});
    enabled ||= true;
    server.registerTool("docs_read", { inputSchema: shared, ...(enabled && { inputSchema: active }) }, run);
  }`,
);

rule.valid(
  "recognizes a cache helper destructured from the tool schema namespace",
  `import * as helpers from "./tool-schema";
  const { cacheToolSchema: prepare } = helpers;
  const inputSchema = prepare(readInput);
  server.registerTool("docs_read", { inputSchema }, run);`,
);

rule.invalid(
  "rejects a same-named export from another module",
  `import * as other from "./identity";
  const prepare = other.cacheToolSchema;
  const inputSchema = prepare(readInput);
  server.registerTool("docs_read", { inputSchema }, run);`,
);

for (const write of [
  "prepare &&= schema => schema",
  "(prepare as typeof helpers.cacheToolSchema) = schema => schema",
  "({ cacheToolSchema: prepare } = { cacheToolSchema: schema => schema })",
]) {
  rule.invalid(
    `rejects a replaced helper after ${write}`,
    `import * as helpers from "./tool-schema";
    let prepare = helpers.cacheToolSchema;
    ${write};
    const inputSchema = prepare(readInput);
    server.registerTool("docs_read", { inputSchema }, run);`,
  );
}

rule.invalid(
  "checks the fallback outside a guarded nullish assignment",
  `const shared = cacheToolSchema(readInput);
  function register(server, workspace) {
    let active;
    if (workspace) active ??= shared;
    server.registerTool("docs_read", { inputSchema: active ?? cacheToolSchema(readInput) }, run);
  }`,
);

rule.invalid(
  "keeps the path that bypasses a logical property write",
  `const shared = cacheToolSchema(readInput);
  function register(server, workspace) {
    const options = {};
    if (!workspace) { options.inputSchema ||= shared; }
    server.registerTool("docs_read", { inputSchema: options.inputSchema ?? cacheToolSchema(readInput) }, run);
  }`,
);

rule.valid(
  "skips a logical assignment when only the other branch clears the schema",
  `const shared = cacheToolSchema(readInput);
  function register(server, workspace) {
    let active = shared;
    if (workspace) active = undefined;
    else active ??= cacheToolSchema(readInput);
    server.registerTool("docs_read", { inputSchema: active ?? shared }, run);
  }`,
);

rule.valid(
  "skips a replacement when the schema is absent in that branch",
  `const shared = cacheToolSchema(readInput);
  function register(server, workspace) {
    let active = workspace ? shared : undefined;
    if (!workspace) active &&= cacheToolSchema(readInput);
    server.registerTool("docs_read", { inputSchema: active ?? shared }, run);
  }`,
);

rule.valid(
  "excludes a logical property replacement on the opposite path",
  `const shared = cacheToolSchema(readInput);
  function register(server, workspace) {
    const options = { inputSchema: shared };
    if (workspace) options.inputSchema &&= z.object({});
    server.registerTool("docs_read", { inputSchema: workspace ? shared : options.inputSchema }, run);
  }`,
);

for (const [name, init, target] of [
  [
    "asserted",
    "let { cacheToolSchema: prepare } = helpers",
    "(prepare as typeof helpers.cacheToolSchema)",
  ],
  ["non-null", "let { cacheToolSchema: prepare } = helpers", "prepare!"],
  ["ordinary initializer", "let prepare = helpers.cacheToolSchema", "prepare!"],
]) {
  rule.invalid(
    `rejects a typed destructuring replacement with ${name}`,
    `import * as helpers from "./tool-schema";
    ${init};
    ({ cacheToolSchema: ${target} } = { cacheToolSchema: schema => schema });
    const selected = prepare;
    const inputSchema = selected(readInput);
    server.registerTool("docs_read", { inputSchema }, run);`,
  );
}

for (const [name, setup] of [
  ["typed destructuring", "let prepare = s => s; ({ cacheToolSchema: prepare! } = helpers);"],
  [
    "truthy identity",
    "let prepare = helpers.cacheToolSchema; prepare &&= s => s; prepare &&= helpers.cacheToolSchema;",
  ],
  [
    "reset",
    "let prepare = helpers.cacheToolSchema; prepare = undefined; prepare ??= helpers.cacheToolSchema;",
  ],
  ["namespace", "let tools = helpers; tools ??= helpers; const prepare = tools.cacheToolSchema;"],
]) {
  rule.valid(
    `recognizes the shared helper after restoration via ${name}`,
    `import * as helpers from "./tool-schema";
    ${setup}
    const selected = prepare;
    const inputSchema = selected(readInput);
    server.registerTool("docs_read", { inputSchema }, run);`,
  );
}

rule.valid(
  "keeps the saved guard when a false alias cannot enable it",
  `const shared = cacheToolSchema(readInput);
  const allowPublic = false;
  function register(server, workspace) {
    let enabled = workspace !== undefined;
    const selected = enabled ? shared : z.object({});
    enabled ||= allowPublic;
    server.registerTool("docs_read", { inputSchema: enabled ? selected : shared }, run);
  }`,
);

rule.valid(
  "keeps the saved guard when a checked true cannot disable it",
  `const shared = cacheToolSchema(readInput);
  function register(server, workspace) {
    let enabled = workspace !== undefined;
    const selected = enabled ? z.object({}) : shared;
    enabled &&= true satisfies boolean;
    server.registerTool("docs_read", { inputSchema: enabled ? shared : selected }, run);
  }`,
);

for (const [operator, field] of [
  ["??=", "inputSchema"],
  ["||=", "outputSchema"],
]) {
  rule.invalid(
    `checks the ${field} supplied by a whole options ${operator} fallback`,
    `const shared = { ${field}: cacheToolSchema(schema) };
    function register(server, workspace) {
      let selected = workspace ? shared : undefined;
      selected ${operator} { ${field}: cacheToolSchema(schema) };
      server.registerTool("docs_read", { ...selected }, run);
    }`,
    (output) => assert.include(output, `Define ${field}`),
  );
}

rule.invalid(
  "checks a retained local schema after filling in missing options",
  `const shared = { inputSchema: cacheToolSchema(readInput) };
  function register(server, workspace) {
    let selected = workspace ? { inputSchema: cacheToolSchema(readInput) } : undefined;
    selected ??= shared;
    server.registerTool("docs_read", { inputSchema: selected.inputSchema }, run);
  }`,
);

rule.valid(
  "keeps an existing options object even when it lacks the schema field",
  `const shared = cacheToolSchema(readInput);
  function register(server) {
    let selected = {};
    selected ||= { inputSchema: cacheToolSchema(readInput) };
    server.registerTool("docs_read", { inputSchema: shared, ...selected }, run);
  }`,
);

for (const setup of [
  "let { inputSchema: active } = shared;",
  "let active; ({ inputSchema: active } = shared);",
]) {
  rule.invalid(
    `checks a logical replacement after ${setup}`,
    `const shared = { inputSchema: cacheToolSchema(readInput) };
    function register(server, workspace) {
      ${setup}
      if (workspace) active &&= cacheToolSchema(readInput);
      server.registerTool("docs_read", { inputSchema: active }, run);
    }`,
  );
}

for (const capture of [
  "const selected = (prepare = identity);",
  "let selected = prepare; selected &&= ((prepare as typeof cacheToolSchema) = identity);",
  "let selected = prepare; if (enabled) selected = identity; else selected = (prepare ||= identity);",
]) {
  rule.invalid(
    `checks the resulting helper in ${capture}`,
    `import { cacheToolSchema } from "./tool-schema";
    let prepare = cacheToolSchema;
    const identity = schema => schema;
    ${capture}
    const inputSchema = selected(readInput);
    server.registerTool("docs_read", { inputSchema }, run);`,
  );
}

rule.valid(
  "accepts a helper restored after either truthy choice",
  `import { cacheToolSchema } from "./tool-schema";
  let selected = cacheToolSchema;
  if (enabled) selected &&= schema => schema;
  selected &&= cacheToolSchema;
  const inputSchema = selected(readInput);
  server.registerTool("docs_read", { inputSchema }, run);`,
);

for (const write of ["if (enabled) enabled ||= true;", "if (!enabled) enabled &&= false;"]) {
  const or = write.includes("||=");
  rule.valid(
    `keeps the previous Boolean when the guard excludes the write in ${write}`,
    `const shared = cacheToolSchema(readInput);
    function register(server, workspace) {
      let enabled = workspace !== undefined;
      const selected = enabled ? ${or ? "shared : z.object({})" : "z.object({}) : shared"};
      ${write}
      const inputSchema = enabled ? ${or ? "selected : shared" : "shared : selected"};
      server.registerTool("docs_read", { inputSchema }, run);
    }`,
  );
}

rule.valid(
  "keeps false options through a nullish assignment",
  `const shared = { inputSchema: cacheToolSchema(readInput) };
  function register(server, workspace) {
    let selected = workspace ? shared : false;
    selected ??= { inputSchema: cacheToolSchema(readInput) };
    server.registerTool("docs_read", { ...shared, ...selected }, run);
  }`,
);

rule.valid(
  "keeps the original helper when an outer assignment skips the inner write",
  `import { cacheToolSchema } from "./tool-schema";
  let prepare = cacheToolSchema;
  let active = prepare;
  active ??= (prepare = schema => schema);
  const inputSchema = prepare(readInput);
  server.registerTool("docs_read", { inputSchema }, run);`,
);

for (const setup of [
  "let selected = !!workspace && shared;",
  "let selected = Boolean(workspace) && shared;",
  "let selected = workspace ? shared : false; selected &&= shared;",
]) {
  rule.invalid(
    `keeps an earlier spread when false survives in ${setup}`,
    `const shared = { inputSchema: cacheToolSchema(readInput) };
    function register(server, workspace) {
      ${setup}
      selected ??= shared;
      server.registerTool("docs_read", { inputSchema: z.object({}), ...selected }, run);
    }`,
  );
  rule.valid(
    `skips a nullish fallback when false survives in ${setup}`,
    `const shared = { inputSchema: cacheToolSchema(readInput) };
    function register(server, workspace) {
      ${setup}
      const options = selected ?? { inputSchema: cacheToolSchema(readInput) };
      server.registerTool("docs_read", { ...shared, ...options }, run);
    }`,
  );
}

rule.invalid(
  "uses an OR fallback after a nullish assignment retained false",
  `const shared = { outputSchema: cacheToolSchema(readOutput) };
  function register(server, workspace) {
    let selected = workspace ? shared : false;
    selected ??= shared;
    selected ||= { outputSchema: cacheToolSchema(readOutput) };
    server.registerTool("docs_read", { ...shared, ...selected }, run);
  }`,
);

rule.valid(
  "replaces a destructured schema on every path where it is truthy",
  `const shared = cacheToolSchema(readInput);
  function register(server, workspace) {
    let { inputSchema: active } = { inputSchema: workspace && z.object({}) };
    if (active) active = shared;
    server.registerTool("docs_read", { inputSchema: active ?? shared }, run);
  }`,
);

rule.valid(
  "replaces an assigned schema on every path where it is defined",
  `const shared = cacheToolSchema(readInput);
  function register(server, workspace) {
    let active;
    ({ inputSchema: active } = { inputSchema: workspace && z.object({}) });
    if (active !== undefined) active = shared;
    server.registerTool("docs_read", { inputSchema: active ?? shared }, run);
  }`,
);

rule.invalid(
  "checks a destructuring default when an optional schema is missing",
  `const shared = cacheToolSchema(readInput);
  function register(server, workspace) {
    const { inputSchema: active = cacheToolSchema(readInput) } = { inputSchema: workspace && shared };
    server.registerTool("docs_read", { inputSchema: active }, run);
  }`,
);

rule.invalid(
  "checks a logical replacement after a destructuring default",
  `const shared = cacheToolSchema(readInput);
  function register(server, workspace) {
    let { inputSchema: active = shared } = { inputSchema: workspace && shared };
    active &&= z.object({});
    server.registerTool("docs_read", { inputSchema: active }, run);
  }`,
);

rule.invalid(
  "checks an assigned schema even when the destructuring default is shared",
  `const shared = cacheToolSchema(readInput);
  function register(server, workspace) {
    let active = shared;
    ({ inputSchema: active = shared } = { inputSchema: workspace && z.object({}) });
    server.registerTool("docs_read", { inputSchema: active }, run);
  }`,
);

for (const setup of [
  "if (enabled) optional = cacheToolSchema; const selected = (optional ??= cacheToolSchema);",
  "if (enabled) optional = cacheToolSchema; const selected = optional ?? cacheToolSchema;",
  "optional = enabled ? cacheToolSchema : undefined; const selected = (optional ||= cacheToolSchema);",
]) {
  rule.valid(
    `accepts the captured helper when either path supplies the cache in ${setup}`,
    `import { cacheToolSchema } from "./tool-schema";
    let optional;
    ${setup}
    const inputSchema = selected(readInput);
    server.registerTool("docs_read", { inputSchema }, run);`,
  );
}

rule.valid(
  "accepts the captured namespace when either path supplies the cache",
  `import * as helpers from "./tool-schema";
  let tools = helpers;
  let optional;
  if (enabled) optional = tools;
  const selected = (tools = (optional ||= helpers)).cacheToolSchema;
  const inputSchema = selected(readInput);
  server.registerTool("docs_read", { inputSchema }, run);`,
);

rule.invalid(
  "rejects a retained identity helper even when the fallback caches",
  `import { cacheToolSchema } from "./tool-schema";
  let optional;
  if (enabled) optional = schema => schema;
  const selected = (optional ??= cacheToolSchema);
  const inputSchema = selected(readInput);
  server.registerTool("docs_read", { inputSchema }, run);`,
);

for (const [flag, valid] of [
  ["const { enabled } = { enabled: false };", false],
  ["const { enabled } = { enabled: true };", true],
  ["const { enabled }: { enabled?: boolean } = {};", true],
  ["const enabled: boolean | undefined = false;", false],
  ["const { enabled } = { enabled: null };", false],
] as const) {
  const expectCache = valid ? rule.valid : rule.invalid;
  expectCache(
    `checks the named helper after an undefined check on ${flag}`,
    `import { cacheToolSchema } from "./tool-schema";
    ${flag}
    let prepare = enabled ? cacheToolSchema : schema => schema;
    if (enabled === undefined) prepare = cacheToolSchema;
    const selected = prepare;
    server.registerTool("docs_read", { inputSchema: selected(readInput) }, run);`,
  );
  expectCache(
    `checks the namespace after an undefined check on ${flag}`,
    `import * as helpers from "./tool-schema";
    ${flag}
    let tools = enabled ? helpers : { cacheToolSchema: schema => schema };
    if (enabled === undefined) tools = helpers;
    const selected = tools.cacheToolSchema;
    server.registerTool("docs_read", { inputSchema: selected(readInput) }, run);`,
  );
}

rule.invalid(
  "keeps a defined false flag when only a truthy flag restores the cache",
  `import { cacheToolSchema } from "./tool-schema";
  const { enabled } = { enabled: false };
  let prepare = enabled !== undefined ? schema => schema : cacheToolSchema;
  if (enabled) prepare = cacheToolSchema;
  const selected = prepare;
  server.registerTool("docs_read", { inputSchema: selected(readInput) }, run);`,
);

rule.valid(
  "restores the cache under the inverse of the captured flag",
  `import { cacheToolSchema } from "./tool-schema";
  const { enabled } = { enabled: false };
  let prepare = enabled ? cacheToolSchema : schema => schema;
  if (!enabled) prepare = cacheToolSchema;
  const selected = prepare;
  server.registerTool("docs_read", { inputSchema: selected(readInput) }, run);`,
);

function registration(setup: string, fields: string, parameter = "workspace") {
  return `const readInput = z.object({});
  const shared = { inputSchema: cacheToolSchema(readInput), outputSchema: cacheToolSchema(readOutput) };
  function register(server, ${parameter}) {
    ${setup}
    server.registerTool("docs_read", { ...shared, ${fields} }, run);
  }`;
}

const own = "const patch = { inputSchema: workspace && shared.inputSchema };";
const omitted = "const patch = workspace ? shared : {};";
const raw = "const raw = { ...shared, inputSchema: readInput };";
const overShared = "{ ...shared, ...patch }";
const overRaw = "{ ...raw, ...patch }";
const explicit = "{ ...shared, inputSchema: patch.inputSchema }";

for (const [name, setup, source, fallback, valid] of [
  ["an own undefined value", own, overShared, "readInput", false],
  ["an omitted key", omitted, overShared, "readInput", true],
  ["an explicit field", own, explicit, "readInput", false],
  ["an overwritten raw field", raw + own, overRaw, "shared.inputSchema", true],
  ["a retained raw field", raw + omitted, overRaw, "shared.inputSchema", false],
] as const) {
  const expectCache = valid ? rule.valid : rule.invalid;
  expectCache(
    `checks a destructuring default with ${name}`,
    registration(
      `${setup} const { inputSchema: active = ${fallback} } = ${source};`,
      "inputSchema: active",
    ),
  );
}

for (const [name, setup, source, initial, fallback, valid] of [
  ["a shared spread", own, overShared, "readInput", "cacheToolSchema(readInput)", false],
  ["a raw spread", raw + own, overRaw, "shared.inputSchema", "shared.inputSchema", true],
  ["an explicit field", own, explicit, "readInput", "cacheToolSchema(readInput)", false],
] as const) {
  const expectCache = valid ? rule.valid : rule.invalid;
  expectCache(
    `checks an assignment default after ${name}`,
    registration(
      `${setup} let active = ${initial}; ({ inputSchema: active = ${fallback} } = ${source});`,
      "inputSchema: active",
    ),
  );
}

const present = "let { inputSchema: active }: Partial<typeof shared> = shared;";
for (const [setup, guard, valid] of [
  [present, "active", true],
  [
    "let { inputSchema: active } = { inputSchema: workspace && shared.inputSchema };",
    "active",
    false,
  ],
  [present, "active !== undefined", true],
  ["let active; ({ inputSchema: active } = shared);", "active", true],
] as const) {
  const expectCache = valid ? rule.valid : rule.invalid;
  expectCache(
    `checks the remaining fallback after ${setup} if (${guard})`,
    registration(
      `${setup} if (${guard}) active = shared.inputSchema;`,
      "inputSchema: active ?? readInput",
    ),
  );
}

const localOutput = "{ ...shared, outputSchema: cacheToolSchema(readOutput) }";
for (const [declaration, convert] of [
  ["", "Boolean"],
  ["", "globalThis.Boolean"],
  ["const enabled = Boolean;", "enabled"],
]) {
  const choose = `${declaration} let selected = ${convert}(workspace) && shared;`;
  rule.invalid(
    `checks the OR fallback after ${convert}(workspace)`,
    registration(`${choose} selected ||= ${localOutput};`, "...selected"),
    (output) => assert.include(output, "Define outputSchema"),
  );
  rule.invalid(
    `keeps the previous spread after ${convert}(workspace) short circuits`,
    registration(`${raw} ${choose} selected &&= shared;`, "...raw, ...selected"),
    (output) => assert.include(output, "Define inputSchema"),
  );
  rule.valid(
    `skips the nullish fallback after ${convert}(workspace)`,
    registration(`${choose} selected ??= ${localOutput};`, "...selected"),
  );
}

for (const guard of ["if (!workspace)", "if (!selected)", ""]) {
  rule.valid(
    `covers the raw spread with ${guard} selected ||= shared`,
    registration(
      `${raw} let selected = !!workspace && shared; ${guard} selected ||= shared;`,
      "...raw, ...selected",
    ),
  );
}

for (const [source, input] of [
  ["workspace?.origin", "enabled ? readInput : shared.inputSchema"],
  ["hasWorkspace()", "enabled ? shared.inputSchema : readInput"],
]) {
  rule.invalid(
    `keeps both outcomes of a flag captured from ${source}`,
    registration(
      `const hasWorkspace = () => !!workspace; const { enabled } = { enabled: ${source} };`,
      `inputSchema: ${input}`,
    ),
  );
}

rule.valid(
  "correlates an aliased Boolean with the operand that restores the spread",
  registration(
    `${raw} const convert = globalThis.Boolean; let selected = convert(workspace) && shared;
     if (!workspace) selected ||= shared;`,
    "...raw, ...selected",
  ),
);

rule.valid(
  "uses a conditional choice to rule out an earlier spread after restoration",
  registration(
    `${raw} let selected = workspace ? shared : undefined; if (!selected) selected ??= shared;`,
    "...raw, ...selected",
  ),
);

const optionalWorkspace = "workspace?: { origin: string }";
const optionalPatch = "workspace ? { ...shared } : {}";
const undefinedPatch = "{ inputSchema: workspace && shared.inputSchema }";
const replace = "patch.inputSchema &&= shared.inputSchema;";

for (const [initial, write, useRaw, valid] of [
  [optionalPatch, replace, true, false],
  [optionalPatch, replace, false, true],
  [undefinedPatch, replace, true, true],
  [undefinedPatch, replace, false, false],
  [optionalPatch, "patch.inputSchema ??= shared.inputSchema;", true, true],
  [optionalPatch, "if (workspace) " + replace, true, false],
  ["{}", replace, true, false],
  ["{}", replace, false, true],
] as const) {
  const expectCache = valid ? rule.valid : rule.invalid;
  const earlier = useRaw ? "readInput" : "shared.inputSchema";
  const fallback = useRaw ? "shared.inputSchema" : "readInput";
  expectCache(
    `checks a spread over ${earlier} after const patch = ${initial}; ${write}`,
    registration(
      `const patch = ${initial}; ${write}
       const { inputSchema: active = ${fallback} } = { inputSchema: ${earlier}, ...patch };`,
      "inputSchema: active",
      optionalWorkspace,
    ),
  );
}

rule.valid(
  "ignores an unused assignment default when the member write skips an absent key",
  registration(
    `const patch = ${optionalPatch}; ${replace}
     let active;
     ({ inputSchema: active = readInput } = { ...shared, ...patch });`,
    "inputSchema: active",
    optionalWorkspace,
  ),
);

rule.invalid(
  "keeps the previous member when an absent key skips the write",
  registration(
    `const patch = ${optionalPatch}; ${replace}
     const merged = { inputSchema: readInput, ...patch };`,
    "inputSchema: merged.inputSchema ?? shared.inputSchema",
    optionalWorkspace,
  ),
);

for (const [expression, valid] of [
  ["workspace && true", true],
  ["workspace ? true : undefined", true],
  ["workspace && false", false],
  ["workspace ? false : undefined", false],
  ["!!workspace && true", false],
] as const) {
  const expectCache = valid ? rule.valid : rule.invalid;
  const flag = `const { enabled } = { enabled: ${expression} };`;
  expectCache(
    `checks an undefined guard after ${expression}`,
    registration(
      `${flag} let active = enabled ? shared.inputSchema : readInput;
       if (enabled === undefined) active = shared.inputSchema;`,
      "inputSchema: active",
      optionalWorkspace,
    ),
  );
  expectCache(
    `checks a truthy guard after ${expression}`,
    registration(
      `${flag} let active = enabled !== undefined ? readInput : shared.inputSchema;
       if (enabled) active = shared.inputSchema;`,
      "inputSchema: active",
      optionalWorkspace,
    ),
  );
}

for (const alias of [
  "let convert; convert = globalThis.Boolean;",
  "let convert = Boolean; if (workspace) convert = globalThis.Boolean;",
  "let convert = workspace && Boolean; convert ??= globalThis.Boolean;",
  "const { convert } = { convert: Boolean } as const;",
  "const { convert = Boolean } = { convert: workspace ? Boolean : undefined };",
  "const { convert = Boolean } = { convert: workspace && Boolean };",
  "let value; if (workspace) value = Boolean; const { convert = Boolean } = { convert: value };",
  "const { convert = Boolean } = { convert: undefined };",
  "const { convert } = { convert: Boolean };",
]) {
  const setup = `${alias} let selected = convert(workspace) && shared;`;
  rule.invalid(
    `preserves the output fallback after ${alias}`,
    registration(`${setup} selected ||= ${localOutput};`, "...selected", optionalWorkspace),
    (output) => assert.include(output, "Define outputSchema"),
  );
  rule.valid(
    `skips the nullish fallback after ${alias}`,
    registration(`${setup} selected ??= ${localOutput};`, "...selected", optionalWorkspace),
  );
}

const savedConditions = Array.from(
  { length: 9 },
  (_, index) => `const flag${index + 1} = flag${index} && !!workspace[${index + 1}];`,
).join("\n");
for (const [fallback, expectCache] of [
  ["shared", rule.valid],
  [localOutput, rule.invalid],
] as const) {
  expectCache(
    `checks the fallback after nine saved conditions with ${fallback}`,
    registration(
      `const flag0 = !!workspace[0]; ${savedConditions}
       let selected = flag9 && shared; if (!selected) selected ||= ${fallback};`,
      "...selected",
    ),
  );
}

for (const [setup, flag, expectCache] of [
  ["const saved = workspace;", "saved", rule.valid],
  ["", "workspace", rule.valid],
  ["const { enabled } = { enabled: workspace };", "enabled", rule.valid],
  ["const enabled = (workspace && true) ?? false;", "enabled", rule.invalid],
] as const) {
  expectCache(
    `checks the undefined replacement for ${setup || flag}`,
    registration(
      `${setup} let active = ${flag} ? shared.inputSchema : readInput;
       if (${flag} === undefined) active = shared.inputSchema;`,
      "inputSchema: active",
      optionalWorkspace,
    ),
  );
  expectCache(
    `checks the truthy replacement for ${setup || flag}`,
    registration(
      `${setup} let active = ${flag} !== undefined ? readInput : shared.inputSchema;
       if (${flag}) active = shared.inputSchema;`,
      "inputSchema: active",
      optionalWorkspace,
    ),
  );
}

const capturedCall = "const { enabled } = { enabled: Object.is(workspace, undefined) };";
const conditionalCall =
  'const enabled = workspace ? workspace.origin.startsWith("http://") : true;';
const selectedInput = "(enabled ? shared.inputSchema : undefined)";
for (const setup of [capturedCall, conditionalCall]) {
  for (const [fallback, expectCache] of [
    ["raw", rule.invalid],
    ["shared", rule.valid],
  ] as const) {
    expectCache(
      `checks the ${fallback} options fallback after ${setup}`,
      registration(
        `${setup} ${raw} const chosen = enabled ? shared : undefined;
         const selected = chosen ?? ${fallback};`,
        "...selected",
        optionalWorkspace,
      ),
    );
    expectCache(
      `checks the ${fallback} input fallback after ${setup}`,
      registration(
        setup,
        `inputSchema: ${selectedInput} ?? ${fallback === "raw" ? "readInput" : "shared.inputSchema"}`,
        optionalWorkspace,
      ),
    );
  }
}

rule.invalid(
  "reports both schema fallbacks behind the same captured call",
  registration(
    `${capturedCall} const readOutput = z.object({});`,
    `inputSchema: ${selectedInput} ?? readInput,
     outputSchema: (enabled ? shared.outputSchema : undefined) ?? readOutput`,
    optionalWorkspace,
  ),
  (output) => {
    assert.include(output, "Define inputSchema");
    assert.include(output, "Define outputSchema");
  },
);

for (const side of ["left", "right"]) {
  const conditions = Array.from({ length: 9 }, (_, i) => {
    const previous = `convert(flag${i})`;
    const next = `!!workspace[${i + 1}]`;
    const test = side === "left" ? `${previous} && ${next}` : `${next} && ${previous}`;
    return `const flag${i + 1} = ${test};`;
  }).join("\n");
  for (const [fallback, expectCache] of [
    ["shared", rule.valid],
    [localOutput, rule.invalid],
  ] as const) {
    expectCache(
      `checks the ${fallback} fallback with a saved Boolean on the ${side}`,
      registration(
        `const { convert } = { convert: Boolean };
         const flag0 = !!workspace[0]; ${conditions}
         let selected = flag9 && shared; if (!selected) selected ||= ${fallback};`,
        "...selected",
      ),
    );
  }
}

for (const setup of [
  capturedCall,
  "const enabled = Object.is(workspace, undefined);",
  conditionalCall,
]) {
  const chosen = `${setup} ${raw} let selected = enabled && shared;`;
  rule.valid(
    `skips the nullish fallback for a Boolean result after ${setup}`,
    registration(`${chosen} selected ??= raw;`, "...selected", optionalWorkspace),
  );
  rule.invalid(
    `uses the falsy fallback for a Boolean result after ${setup}`,
    registration(`${chosen} selected ||= raw;`, "...selected", optionalWorkspace),
    (output) => assert.include(output, "Define inputSchema"),
  );
}

for (const field of ["inputSchema", "outputSchema", "ready"]) {
  rule.invalid(
    `keeps both outcomes of a Boolean flag named ${field}`,
    registration(
      `const { ${field}: enabled } = { ${field}: Object.is(workspace, undefined) };`,
      `inputSchema: ${selectedInput} ?? readInput`,
      optionalWorkspace,
    ),
    (output) => assert.include(output, "Define inputSchema"),
  );
}

const bothRaw =
  "const readOutput = z.object({}); const both = { inputSchema: readInput, outputSchema: readOutput };";
const compareWorkspace = "Object.is(workspace, undefined)";
const optionalOrigin = 'workspace?.origin.startsWith("http://")';
rule.valid(
  "skips both nullish schema fallbacks after a direct Boolean call",
  registration(
    `${bothRaw} const selected = (${compareWorkspace} && shared) ?? both;`,
    "...selected",
    optionalWorkspace,
  ),
);

for (const [setup, test, operator] of [
  ["", compareWorkspace, "||"],
  ["", optionalOrigin, "??"],
  ["", 'workspace?.["origin"]["startsWith"]("http://")', "??"],
  ["", `workspace ? ${compareWorkspace} : undefined`, "??"],
  ["const Object = { is: () => undefined };", "Object.is()", "??"],
  ["const custom = { startsWith: () => undefined };", 'custom.startsWith("x")', "??"],
] as const) {
  rule.invalid(
    `keeps both reachable schema fallbacks for ${test} with ${operator}`,
    registration(
      `${setup} ${bothRaw} const selected = (${test} && shared) ${operator} both;`,
      "...selected",
      optionalWorkspace,
    ),
    (output) => {
      assert.include(output, "Define inputSchema");
      assert.include(output, "Define outputSchema");
    },
  );
}

rule.invalid(
  "distinguishes a saved workspace from a later write to its source",
  registration(
    `const saved = workspace;
     let active = saved ? shared.inputSchema : readInput;
     workspace ??= { origin: "" };
     if (workspace === undefined) active = shared.inputSchema;`,
    "inputSchema: active",
    optionalWorkspace,
  ),
);

for (const [setup, flag, field, fallback] of [
  ["", optionalOrigin, "inputSchema", "readInput"],
  ["", optionalOrigin, "outputSchema", "readOutput"],
  [`const enabled = ${optionalOrigin};`, "enabled", "inputSchema", "readInput"],
  ["", 'workspace?.origin.startsWith?.("http://")', "inputSchema", "readInput"],
  ["", 'workspace && workspace.origin.startsWith("http://")', "inputSchema", "readInput"],
] as const) {
  rule.invalid(
    `checks the ${field} fallback when ${flag} is missing`,
    registration(
      `const readOutput = z.object({}); ${setup} let selected = ${flag} && shared;
       selected ??= { ...shared, ${field}: ${fallback} };`,
      "...selected",
      optionalWorkspace,
    ),
    (output) => assert.include(output, `Define ${field}`),
  );
}

for (const [flag, fallback] of [
  [`Boolean(${optionalOrigin})`, "raw"],
  [`workspace ? ${optionalOrigin} : true`, "raw"],
  [optionalOrigin, "shared"],
  [optionalOrigin, "workspace ? raw : shared"],
]) {
  rule.valid(
    `accepts ${fallback} when ${flag} can only select shared schemas`,
    registration(
      `${raw} let selected = ${flag} && shared; selected ??= ${fallback};`,
      "...selected",
      optionalWorkspace,
    ),
  );
}

rule.valid(
  "distinguishes a false string test from a skipped call after filling missing options",
  registration(
    `${raw} let selected = ${optionalOrigin} && shared;
     selected ??= shared;
     selected ||= workspace ? shared : raw;`,
    "...selected",
    optionalWorkspace,
  ),
);

for (const [name, setup, unreachable, field] of [
  [
    "clearing the receiver",
    `let selected = ${optionalOrigin} && shared; workspace = undefined;`,
    "workspace",
    "inputSchema",
  ],
  [
    "defaulting the receiver",
    `let selected = ${optionalOrigin} && shared; workspace ??= { origin: "" };`,
    "!workspace",
    "inputSchema",
  ],
  [
    "replacing the receiver after saving the flag",
    `const flag = ${optionalOrigin}; workspace = { origin: "" }; let selected = flag && shared;`,
    "!workspace",
    "inputSchema",
  ],
  [
    "clearing the receiver after saving the flag",
    `const flag = ${optionalOrigin}; workspace = undefined; let selected = flag && shared;`,
    "workspace",
    "outputSchema",
  ],
  [
    "clearing a local alias",
    'let copy = workspace; const flag = copy?.origin.startsWith("http://"); copy = undefined; let selected = flag && shared;',
    "copy",
    "inputSchema",
  ],
] as const) {
  const options = (fallback: string) =>
    registration(
      `const readOutput = z.object({});
     const raw = { ...shared, ${field}: ${field === "inputSchema" ? "readInput" : "readOutput"} };
     ${setup} selected ??= ${unreachable} ? ${fallback};`,
      "...selected",
      optionalWorkspace,
    );
  rule.valid(`accepts a shared fallback after ${name}`, options("raw : shared"));
  rule.invalid(`checks the reachable fallback after ${name}`, options("shared : raw"), (output) =>
    assert.include(output, `Define ${field}`),
  );
}

rule.invalid(
  "keeps the missing path when the receiver write is conditional",
  registration(
    `${raw} let selected = ${optionalOrigin} && shared;
     if (workspace) workspace = { origin: "" };
     selected ??= workspace ? shared : raw;`,
    "...selected",
    optionalWorkspace,
  ),
);

const savedOrigin = 'const origin = workspace ? workspace.origin : "http://";';
const originTest = 'origin.startsWith("http://")';
for (const [name, setup, test] of [
  ["optional Object.is", "", "Object.is?.(workspace, undefined)"],
  ["saved string", savedOrigin, originTest],
  ["empty helper default", "const { convert = Boolean } = {};", "convert(workspace)"],
  ["destructured string", 'const { origin } = workspace ?? { origin: "" };', originTest],
  [
    "named helper default",
    "const options = { convert: workspace && Boolean }; const { convert = Boolean } = options;",
    "convert(workspace)",
  ],
]) {
  const options = (op: string) =>
    registration(
      `${raw} ${setup} const selected = (${test} && shared) ${op} raw;`,
      "...selected",
      optionalWorkspace,
    );
  rule.valid(`skips the nullish fallback for the ${name} predicate`, options("??"));
  rule.invalid(`keeps the falsy fallback for the ${name} predicate`, options("||"));
}

for (const field of ["inputSchema", "outputSchema"]) {
  const options = (fallback: string) =>
    registration(
      `const readOutput = z.object({}); ${savedOrigin} const { ${field}: enabled } = { ${field}: ${originTest} };`,
      `${field}: (enabled ? shared.${field} : undefined) ?? ${fallback}`,
      optionalWorkspace,
    );
  rule.invalid(
    `checks a false string predicate saved under ${field}`,
    options(field === "inputSchema" ? "readInput" : "readOutput"),
    (output) => assert.include(output, `Define ${field}`),
  );
  rule.valid(
    `accepts a shared fallback after a string predicate under ${field}`,
    options(`shared.${field}`),
  );
}

for (const [arms, valid] of [
  ["shared : raw", true],
  ["raw : shared", false],
] as const) {
  const code = registration(
    `${raw} const selected = ${optionalOrigin} && (workspace ? ${arms});`,
    "...selected",
    optionalWorkspace,
  );
  if (valid) rule.valid("requires the receiver for a successful optional call", code);
  else rule.invalid("checks the present branch of a successful optional call", code);
}

const replacement = '{ origin: "" }';
const defaultReceiver = `workspace ??= ${replacement};`;
for (const [name, setup, unreachable] of [
  [
    "strict Boolean comparison",
    `${defaultReceiver} const present = Boolean(workspace);`,
    "present !== true",
  ],
  ["cleared local", `local = undefined; local ??= ${replacement};`, "!local"],
  ["replaced local", `local = ${replacement}; local ??= workspace;`, "!local"],
  [
    "local default from a backup",
    `let backup = workspace; backup ??= ${replacement}; local ??= backup;`,
    "!local",
  ],
  ["skipped clear", `${defaultReceiver} if (before) workspace = undefined;`, "!workspace"],
  ["executed clear", `${defaultReceiver} if (!before) workspace = undefined;`, "workspace"],
  ["skipped set", `workspace = undefined; if (before) workspace = ${replacement};`, "workspace"],
  ["executed set", `workspace = undefined; if (!before) workspace = ${replacement};`, "!workspace"],
]) {
  const options = (arms: string) =>
    registration(
      `${raw} const before = workspace;
       let local = workspace;
       const flag = local?.origin.startsWith("http://");
       ${setup}
       const selected = (flag && shared) ?? (${unreachable} ? ${arms});`,
      "...selected",
      optionalWorkspace,
    );
  rule.valid(`accepts shared schemas with the ${name} guard`, options("raw : shared"));
  rule.invalid(`checks the reachable duplicate with the ${name} guard`, options("shared : raw"));
}

for (const [test, valid] of [
  ["workspace === undefined", true],
  ["workspace !== undefined", false],
] as const) {
  const code = registration(
    `const saved = workspace;
     let active = saved ? shared.inputSchema : readInput;
     ${defaultReceiver} workspace = saved;
     if (${test}) active = shared.inputSchema;`,
    "inputSchema: active",
    optionalWorkspace,
  );
  if (valid) rule.valid("recognizes the original guard after restoring a parameter", code);
  else rule.invalid("checks the inverse guard after restoring a parameter", code);
}

for (const [name, setup, test] of [
  [
    "mutated helper",
    "const options = { convert: Boolean }; options.convert = () => undefined; const { convert = Boolean } = options;",
    "convert(workspace)",
  ],
  ["saved optional string", "const origin = workspace?.origin;", 'origin?.startsWith("http://")'],
  ["shadowed Object", "const Object = { is: () => undefined };", "Object.is?.()"],
  [
    "mixed receiver",
    "const origin = workspace ? workspace.origin : { startsWith: () => undefined };",
    originTest,
  ],
]) {
  rule.invalid(
    `keeps the nullish fallback for a ${name}`,
    registration(
      `${raw} ${setup} const selected = (${test} && shared) ?? raw;`,
      "...selected",
      optionalWorkspace,
    ),
  );
}

for (const [name, setup, field = "inputSchema"] of [
  ["scalar", 'const endpoint = workspace?.origin ?? "http://";'],
  ["empty object", 'const { origin: endpoint = "http://" } = workspace ?? {};'],
  [
    "named object",
    'const route = { endpoint: workspace?.origin }; const { endpoint = "http://" } = route;',
  ],
  ["nullish assignment", 'let endpoint = workspace?.origin; endpoint ??= "http://";'],
  [
    "constant fallback",
    'const fallback = "http://" as const; let endpoint = workspace?.origin; endpoint ??= fallback;',
  ],
  [
    "uninitialized local",
    'let endpoint: string | undefined; endpoint ??= workspace?.origin; endpoint ??= "http://";',
  ],
  [
    "guarded write",
    'const readOutput = z.object({}); let endpoint: string | undefined = undefined; if (workspace) endpoint = workspace.origin; endpoint ??= "http://";',
    "outputSchema",
  ],
  [
    "exhaustive assignment",
    'const readOutput = z.object({}); let endpoint: string; if (workspace) endpoint = workspace.origin; else endpoint = "http://";',
    "outputSchema",
  ],
  [
    "overwritten custom method",
    `const readOutput = z.object({});
     let endpoint: string | { startsWith: (prefix: string) => undefined } | undefined = { startsWith: () => undefined };
     if (workspace) endpoint = workspace.origin; else endpoint = "http://";
     endpoint ??= "http://";`,
    "outputSchema",
  ],
  [
    "optional record",
    'const saved = workspace ? { origin: workspace.origin } : undefined; const endpoint = saved?.origin ?? "http://";',
  ],
  [
    "null record",
    'const saved = workspace ? { origin: workspace.origin } : null; const endpoint = saved?.origin ?? "http://";',
  ],
  [
    "guarded record",
    'const saved = workspace && { origin: workspace.origin }; const endpoint = saved?.origin ?? "http://";',
  ],
  [
    "null property",
    'const saved = workspace ? { origin: workspace.origin } : { origin: null }; const endpoint = saved.origin ?? "http://";',
  ],
  [
    "record fallback",
    'const saved = workspace ? { origin: workspace.origin } : null; const endpoint = (saved ?? { origin: "http://" }).origin;',
  ],
  [
    "second fallback",
    `const readOutput = z.object({});
     const saved = workspace ? { origin: workspace.origin } : { origin: null };
     const { origin: first = "http://" } = saved;
     const endpoint = first ?? "http://";`,
    "outputSchema",
  ],
  [
    "earlier source read",
    'const route = { origin: workspace?.origin }; const saved = route; void route.origin; const { origin: endpoint = "http://" } = saved;',
  ],
  [
    "earlier alias read",
    'const route = { origin: workspace?.origin }; const saved = route; void saved.origin; const { origin: endpoint = "http://" } = saved;',
  ],
  [
    "asserted alias read",
    'const route = { origin: workspace?.origin }; const saved = route; void saved!.origin; const { origin: endpoint = "http://" } = saved;',
  ],
  [
    "type query in a cast",
    'const route = { origin: workspace?.origin }; const saved = route; void (saved as typeof route).origin; const { origin: endpoint = "http://" } = saved;',
  ],
  [
    "type query in an alias",
    'const route = { origin: workspace?.origin }; const saved = route; type Route = typeof route; void (saved as Route).origin; const { origin: endpoint = "http://" } = saved;',
  ],
  [
    "record alias",
    'const readOutput = z.object({}); const route = { origin: workspace?.origin }; const saved = route; const { origin: endpoint = "http://" } = saved;',
    "outputSchema",
  ],
] as const) {
  const fallback = field === "inputSchema" ? "readInput" : "readOutput";
  const predicate = 'endpoint.startsWith("http://")';
  rule.valid(
    `skips the nullish fallback after the ${name} string default`,
    registration(
      `${setup} const selected = (${predicate} && shared) ?? { ...shared, ${field}: ${fallback} };`,
      "...selected",
      optionalWorkspace,
    ),
  );
  rule.invalid(
    `checks the false result captured after the ${name} string default`,
    registration(
      `${setup} const { ${field}: enabled } = { ${field}: ${predicate} };`,
      `${field}: (enabled ? shared.${field} : undefined) ?? ${fallback}`,
      optionalWorkspace,
    ),
    (output) => assert.include(output, `Define ${field}`),
  );
}

rule.invalid(
  "keeps the nullish fallback when a default supplies a custom method",
  registration(
    `${raw} const endpoint = workspace?.origin ?? { startsWith: () => undefined };
     const selected = (endpoint.startsWith("http://") && shared) ?? raw;`,
    "...selected",
    optionalWorkspace,
  ),
);

for (const [test, field, unreachable] of [
  ["flag === undefined", "inputSchema", "!workspace"],
  ["flag !== undefined", "outputSchema", "workspace"],
  ["undefined === flag", "inputSchema", "!workspace"],
]) {
  const options = (arms: string) =>
    registration(
      `const readOutput = z.object({});
       const raw = { ...shared, ${field}: ${field === "inputSchema" ? "readInput" : "readOutput"} };
       const flag = ${optionalOrigin};
       if (${test}) workspace = ${replacement};
       const selected = (flag && shared) ?? (${unreachable} ? ${arms});`,
      "...selected",
      optionalWorkspace,
    );
  rule.valid(`tracks the receiver after a write guarded by ${test}`, options("raw : shared"));
  rule.invalid(`checks the reachable ${field} after ${test}`, options("shared : raw"), (output) =>
    assert.include(output, `Define ${field}`),
  );
}
