import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

export default defineRule({
  meta: {
    type: "problem",
    docs: { description: "Reuse cached MCP tool schemas across requests." },
  },
  create({ sourceCode, report }) {
    const bindingOf = (node: ESTree.Node) => {
      const { references } = sourceCode.getScope(node);
      return references.find((ref) => ref.identifier === node)?.resolved;
    };
    const declarationOf = (node: ESTree.Node) => bindingOf(node)?.defs[0]?.node;

    const stableDefinition = (node: ESTree.Node) => {
      const binding = bindingOf(node);
      if (binding?.references.some((ref) => ref.isWrite() && !ref.init)) return;
      return binding?.defs[0];
    };

    function isStableVariable(node: ESTree.Node) {
      const value = Option.getOrUndefined(unwrapExpression(node));
      if (value?.type !== "Identifier") return false;
      const declaration = stableDefinition(value)?.node;
      return declaration?.type === "VariableDeclarator" && declaration.id.type === "Identifier";
    }

    function guardKey(node: ESTree.Node) {
      const negated = node.type === "UnaryExpression" && node.operator === "!";
      const test = negated ? node.argument : node;
      if (test.type !== "Identifier") return;
      const definition = stableDefinition(test);
      if (definition?.type !== "Parameter" && definition?.type !== "Variable") return;
      return `${negated ? "!" : ""}${definition.name.start}`;
    }

    const initializer = (node: ESTree.Node) => {
      const value = Option.getOrUndefined(unwrapExpression(node));
      if (value?.type !== "Identifier") return value;
      const declaration = declarationOf(value);
      if (declaration?.type === "VariableDeclarator")
        return Option.getOrUndefined(unwrapExpression(declaration.init));
    };

    function isCache(callee: ESTree.Node) {
      if (callee.type === "Identifier") {
        const declaration = declarationOf(callee);
        const name = declaration?.type === "ImportSpecifier" ? declaration.imported : callee;
        return Option.getOrUndefined(getPropertyName(name)) === "cacheToolSchema";
      }
      return (
        callee.type === "MemberExpression" &&
        callee.object.type === "Identifier" &&
        declarationOf(callee.object)?.type === "ImportNamespaceSpecifier" &&
        Option.getOrUndefined(getPropertyName(callee.property)) === "cacheToolSchema"
      );
    }

    const checked = new Set<ESTree.Node>();
    function checkSchema(node: ESTree.Node, key: string) {
      const schema = initializer(node);
      if (!schema || checked.has(schema)) return;
      checked.add(schema);
      if (schema.type === "Identifier") {
        if (isStableVariable(node) && isStableVariable(schema)) checkSchema(schema, key);
        return;
      }
      if (schema.type === "LogicalExpression" && schema.operator === "&&") {
        checkSchema(schema.right, key);
        return;
      }
      if (schema.type === "ConditionalExpression") {
        checkSchema(schema.consequent, key);
        checkSchema(schema.alternate, key);
        return;
      }
      if (schema.type !== "CallExpression") return;
      if (isCache(schema.callee) && sourceCode.getScope(schema).block.type === "Program") return;
      report({
        node,
        message: `Define ${key} with cacheToolSchema(...) at module scope so requests reuse it.`,
      });
    }

    function checkOption(
      node: ESTree.Node,
      key: string,
      overrides = new Map<ESTree.Node, boolean>(),
      guards?: Set<string>,
    ): boolean {
      const options = initializer(node);
      if (!options) return false;
      const known = overrides.get(options);
      if (known !== undefined) return known;
      overrides.set(options, false);
      let found = false;
      if (options.type === "Identifier") {
        if (isStableVariable(node) && isStableVariable(options))
          found = checkOption(options, key, overrides, guards);
      } else if (options.type === "LogicalExpression" && options.operator === "&&") {
        const guard = guardKey(options.left);
        if (!guard || !guards?.has(guard)) {
          if (checkOption(options.right, key, overrides) && guard) guards?.add(guard);
        }
      } else if (options.type === "ConditionalExpression") {
        const consequent = checkOption(options.consequent, key, overrides);
        const alternate = checkOption(options.alternate, key, overrides);
        found = consequent && alternate;
      } else if (options.type === "ObjectExpression") {
        const covered = new Set<string>();
        found = options.properties.toReversed().some((property) => {
          if (property.type === "SpreadElement")
            return checkOption(property.argument, key, overrides, covered);
          if (Option.getOrUndefined(getPropertyName(property.key)) !== key) return false;
          checkSchema(property.value, key);
          return true;
        });
      }
      if (options.type === "Identifier" || options.type === "LogicalExpression")
        overrides.delete(options);
      else overrides.set(options, found);
      return found;
    }

    return {
      CallExpression({ callee, arguments: args }) {
        if (callee.type !== "MemberExpression" || !args[1]) return;
        if (Option.getOrUndefined(getPropertyName(callee.property)) !== "registerTool") return;
        checkOption(args[1], "inputSchema");
        checkOption(args[1], "outputSchema");
      },
    };
  },
});
