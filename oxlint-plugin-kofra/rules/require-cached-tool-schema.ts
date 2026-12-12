import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

export default defineRule({
  meta: {
    type: "problem",
    docs: { description: "Reuse cached MCP tool schemas across requests." },
  },
  create({ sourceCode, report }) {
    const initializer = (node: ESTree.Node) => {
      const value = Option.getOrUndefined(unwrapExpression(node));
      if (value?.type !== "Identifier") return value;
      const binding = sourceCode.getScope(value).references.find((ref) => ref.identifier === value);
      const declaration = binding?.resolved?.defs[0]?.node;
      if (declaration?.type === "VariableDeclarator")
        return Option.getOrUndefined(unwrapExpression(declaration.init));
    };

    const checked = new Set<ESTree.ObjectExpression>();
    function checkOptions(node: ESTree.Node) {
      const options = initializer(node);
      if (options?.type !== "ObjectExpression" || checked.has(options)) return;
      checked.add(options);
      for (const property of options.properties) {
        if (property.type === "SpreadElement") {
          checkOptions(property.argument);
          continue;
        }
        const key = Option.getOrUndefined(getPropertyName(property.key));
        if (key !== "inputSchema" && key !== "outputSchema") continue;

        const schema = initializer(property.value);
        if (schema?.type !== "CallExpression") continue;
        if (
          schema.callee.type === "Identifier" &&
          schema.callee.name === "cacheToolSchema" &&
          sourceCode.getScope(schema).block.type === "Program"
        )
          continue;

        report({
          node: property.value,
          message: `Define ${key} with cacheToolSchema(...) at module scope so requests reuse it.`,
        });
      }
    }

    return {
      CallExpression({ callee, arguments: args }) {
        if (callee.type !== "MemberExpression" || !args[1]) return;
        if (Option.getOrUndefined(getPropertyName(callee.property)) === "registerTool")
          checkOptions(args[1]);
      },
    };
  },
});
