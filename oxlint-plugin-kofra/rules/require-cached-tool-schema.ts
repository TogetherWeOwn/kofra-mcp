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

    type Guards = ReadonlyMap<ESTree.Node, boolean>;

    function assume(guards: Guards, node: ESTree.Node, truthy: boolean): Guards | undefined {
      const negated = node.type === "UnaryExpression" && node.operator === "!";
      const test = negated ? node.argument : node;
      if (test.type !== "Identifier") return guards;
      const definition = stableDefinition(test);
      if (definition?.type !== "Parameter" && definition?.type !== "Variable") return guards;
      const value = truthy !== negated;
      const known = guards.get(definition.name);
      if (known !== undefined) return known === value ? guards : undefined;
      return new Map(guards).set(definition.name, value);
    }

    const initializer = (node: ESTree.Node) => {
      const value = Option.getOrUndefined(unwrapExpression(node));
      if (value?.type !== "Identifier") return value;
      const declaration = declarationOf(value);
      if (declaration?.type === "VariableDeclarator")
        return Option.getOrUndefined(unwrapExpression(declaration.init));
    };

    function isCache(callee: ESTree.Node, seen = new Set<ESTree.Node>()): boolean {
      if (isStableVariable(callee)) {
        const target = initializer(callee);
        if (!target || seen.has(target)) return false;
        return isCache(target, seen.add(target));
      }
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

    const reported = new Set<ESTree.Node>();
    const visiting = new Set<ESTree.Node>();

    // Return the paths that still need a schema. A fallback or earlier spread only applies there.
    function check(
      node: ESTree.Node,
      key: string,
      part: "options" | "schema",
      guards: Guards = new Map(),
    ): Guards | undefined {
      const value = initializer(node);
      if (!value || visiting.has(value)) return guards;
      visiting.add(value);
      let remaining: Guards | undefined = guards;
      if (value.type === "Identifier") {
        if (isStableVariable(node) && isStableVariable(value))
          remaining = check(value, key, part, guards);
      } else if (
        value.type === "ConditionalExpression" ||
        (value.type === "LogicalExpression" && value.operator === "&&")
      ) {
        const conditional = value.type === "ConditionalExpression";
        const test = conditional ? value.test : value.left;
        const yes = assume(guards, test, true);
        const no = assume(guards, test, false);
        const onTrue = yes && check(conditional ? value.consequent : value.right, key, part, yes);
        const onFalse = conditional && no ? check(value.alternate, key, part, no) : no;
        remaining = onTrue && onFalse ? guards : (onTrue ?? onFalse);
      } else if (part === "options" && value.type === "ObjectExpression") {
        for (const property of value.properties.toReversed()) {
          if (property.type === "SpreadElement") {
            remaining = check(property.argument, key, "options", remaining);
            if (!remaining) break;
          } else if (Option.getOrUndefined(getPropertyName(property.key)) === key) {
            check(property.value, key, "schema", remaining);
            remaining = undefined;
            break;
          }
        }
      } else if (part === "schema" && value.type === "LogicalExpression") {
        const fallback = check(value.left, key, "schema", guards);
        const right = fallback && assume(fallback, value.left, false);
        remaining = right && check(value.right, key, "schema", right);
      } else if (part === "schema" && value.type === "CallExpression") {
        const cache = isCache(value.callee);
        if (cache) remaining = undefined;
        if (
          (!cache || sourceCode.getScope(value).block.type !== "Program") &&
          !reported.has(value)
        ) {
          reported.add(value);
          report({
            node,
            message: `Define ${key} with cacheToolSchema(...) at module scope so requests reuse it.`,
          });
        }
      }
      visiting.delete(value);
      return remaining;
    }

    return {
      CallExpression({ callee, arguments: args }) {
        if (callee.type !== "MemberExpression" || !args[1]) return;
        if (Option.getOrUndefined(getPropertyName(callee.property)) !== "registerTool") return;
        check(args[1], "inputSchema", "options");
        check(args[1], "outputSchema", "options");
      },
    };
  },
});
