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

    type Guards = ReadonlyMap<string, boolean>;
    type Source = { value: ESTree.Node; test?: ESTree.Node };

    // Work back from the read. An unconditional assignment supersedes all earlier values.
    function sources(node: ESTree.Node): Source[] {
      const binding = bindingOf(node);
      const declaration = binding?.defs[0]?.node;
      if (
        !binding ||
        declaration?.type !== "VariableDeclarator" ||
        declaration.id.type !== "Identifier"
      )
        return [];
      const values: Source[] = [];
      for (const ref of binding.references.toReversed()) {
        if (!ref.isWrite() || ref.init || ref.identifier.start >= node.start) continue;
        const assignment = ref.identifier.parent;
        if (assignment?.type !== "AssignmentExpression" || assignment.operator !== "=") continue;
        const statement = assignment.parent;
        const block = declaration.parent.parent;
        if (statement.type === "ExpressionStatement" && statement.parent === block) {
          values.push({ value: assignment.right });
          return values;
        }
        const body = statement.parent?.type === "BlockStatement" ? statement.parent : statement;
        const branch = body.parent;
        const test =
          branch?.type === "IfStatement" && branch.consequent === body && branch.parent === block
            ? branch.test
            : assignment;
        values.push({ value: assignment.right, test });
      }
      if (declaration.init) values.push({ value: declaration.init });
      return values;
    }

    function resolve(node: ESTree.Node, aliasesOnly = false): ESTree.Node {
      const seen = new Set<ESTree.Node>();
      let value = node;
      while (!seen.has(value)) {
        seen.add(value);
        value = Option.getOrUndefined(unwrapExpression(value)) ?? value;
        if (value.type === "TSInstantiationExpression") {
          value = value.expression;
          continue;
        }
        if (value.type !== "Identifier") break;
        const latest = sources(value)[0];
        if (!latest || latest.test) break;
        if (aliasesOnly && latest.value.type !== "Identifier") break;
        value = latest.value;
      }
      return value;
    }

    function isCache(callee: ESTree.Node) {
      const target = resolve(callee);
      if (target.type === "Identifier") {
        const declaration = declarationOf(target);
        if (!declaration) return target.name === "cacheToolSchema";
        return (
          declaration.type === "ImportSpecifier" &&
          Option.getOrUndefined(getPropertyName(declaration.imported)) === "cacheToolSchema"
        );
      }
      if (
        target.type !== "MemberExpression" ||
        Option.getOrUndefined(getPropertyName(target.property)) !== "cacheToolSchema"
      )
        return false;
      const receiver = resolve(target.object);
      return (
        receiver.type === "Identifier" &&
        declarationOf(receiver)?.type === "ImportNamespaceSpecifier"
      );
    }

    function memberValue(member: ESTree.MemberExpression) {
      const object = resolve(member.object);
      if (
        object.type !== "ObjectExpression" ||
        (member.computed && member.property.type !== "Literal")
      )
        return;
      const key = Option.getOrUndefined(getPropertyName(member.property));
      if (!key) return;
      for (const property of object.properties.toReversed()) {
        if (
          property.type === "SpreadElement" ||
          (property.computed && property.key.type !== "Literal")
        )
          return;
        if (Option.getOrUndefined(getPropertyName(property.key)) === key) return property.value;
      }
    }

    function definednessTest(subject: ESTree.Node) {
      let test = subject;
      if (subject.type === "CallExpression" && !subject.arguments.length) {
        const predicate = resolve(subject.callee);
        if (
          predicate.type === "ArrowFunctionExpression" &&
          !predicate.async &&
          !predicate.params.length
        )
          test = predicate.body;
      }
      if (
        test.type === "BinaryExpression" &&
        (test.operator === "!==" || test.operator === "===") &&
        test.right.type === "Identifier" &&
        test.right.name === "undefined" &&
        !declarationOf(test.right)
      )
        return test;
    }

    function assume(guards: Guards, node: ESTree.Node, truthy: boolean): Guards | undefined {
      const expression = resolve(node);
      const negated = expression.type === "UnaryExpression" && expression.operator === "!";
      const subject = negated ? expression.argument : expression;
      const comparison = definednessTest(subject);
      const test = comparison?.left ?? resolve(negated ? subject : node, true);
      if (test.type !== "Identifier") return guards;
      let value = truthy !== negated;
      if (comparison?.operator === "===") value = !value;
      const binding = bindingOf(test);
      const definition = binding?.defs[0];
      if (!binding || (definition?.type !== "Parameter" && definition?.type !== "Variable"))
        return guards;
      const writes = binding.references.filter((ref) => ref.isWrite() && !ref.init);
      if (writes.some((ref) => ref.from.variableScope !== binding.scope.variableScope))
        return guards;
      // A predicate reads its captured binding at the call site.
      const position = comparison ? subject.start : test.start;
      const version =
        writes.findLast((ref) => ref.identifier.start < position)?.identifier ?? definition.name;
      const key = (comparison ? "defined" : "truthy") + version.start;
      const known = guards.get(key);
      if (known !== undefined) return known === value ? guards : undefined;
      return new Map(guards).set(key, value);
    }

    function join(a: Guards | undefined, b: Guards | undefined) {
      if (!a || !b) return a ?? b;
      return new Map([...a].filter(([key, value]) => b.get(key) === value));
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
      const value = resolve(node);
      if (visiting.has(value)) return guards;
      visiting.add(value);
      let remaining: Guards | undefined = guards;
      if (value.type === "Identifier") {
        let pending: Guards | undefined = guards;
        let missing: Guards | undefined;
        for (const source of sources(value)) {
          const selected = source.test ? assume(pending, source.test, true) : pending;
          if (selected) missing = join(missing, check(source.value, key, part, selected));
          pending = source.test ? assume(pending, source.test, false) : undefined;
          if (!pending) break;
        }
        remaining = join(missing, pending);
      } else if (value.type === "MemberExpression") {
        const property = memberValue(value);
        if (property) remaining = check(property, key, part, guards);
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
        remaining = join(onTrue, onFalse);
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
