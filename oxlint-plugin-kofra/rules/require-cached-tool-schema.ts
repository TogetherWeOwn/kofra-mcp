import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

function propertyName(node: Extract<ESTree.Node, { type: "Property" | "MemberExpression" }>) {
  const key = node.type === "MemberExpression" ? node.property : node.key;
  if (node.computed && key.type !== "Literal") return;
  return Option.getOrUndefined(getPropertyName(key));
}

function fromToolSchema(declaration: ESTree.ImportSpecifier | ESTree.ImportNamespaceSpecifier) {
  const parent = declaration.parent;
  return parent.type === "ImportDeclaration" && parent.source.value === "./tool-schema";
}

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
    type Source = {
      value: ESTree.Node;
      test?: ESTree.Node;
      alternate?: boolean;
      property?: boolean;
      logical?: ESTree.AssignmentExpression;
    };

    // Only completed writes can reach a read. The RHS still sees the previous value.
    function sources(node: ESTree.Node, field?: string): Source[] {
      const binding = bindingOf(node);
      const declaration = binding?.defs[0]?.node;
      if (!binding || declaration?.type !== "VariableDeclarator") return [];
      const values: Source[] = [];
      const block = declaration.parent.parent;
      for (const ref of binding.references.toReversed()) {
        if (ref.init || ref.identifier.start >= node.start) continue;
        const member = ref.identifier.parent;
        const property =
          field !== undefined &&
          member?.type === "MemberExpression" &&
          member.object === ref.identifier &&
          propertyName(member) === field;
        let assignment: ESTree.Node | undefined = ref.writeExpr?.parent;
        if (property) {
          let target: ESTree.Node = member;
          while (target.parent && Option.getOrUndefined(unwrapExpression(target.parent)) === member)
            target = target.parent;
          assignment = target.parent ?? undefined;
          if (assignment?.type !== "AssignmentExpression" || assignment.left !== target) continue;
        }
        if (assignment?.type !== "AssignmentExpression" || assignment.end > node.start) continue;
        const value =
          assignment.left.type === "ObjectPattern" ? ref.identifier.parent : assignment.right;
        const source = { value, property };
        const statement = assignment.parent;
        if (assignment.operator !== "=") {
          values.push({
            ...source,
            logical: assignment,
            test: assignment.left,
            alternate: assignment.operator !== "&&=",
          });
          continue;
        }
        if (statement.type === "ExpressionStatement" && statement.parent === block) {
          values.push(source);
          return values;
        }
        const body = statement.parent?.type === "BlockStatement" ? statement.parent : statement;
        const branch = body.parent;
        if (branch?.type === "IfStatement" && branch.parent === block)
          values.push({ ...source, test: branch.test, alternate: branch.alternate === body });
        else values.push({ ...source, test: assignment });
      }
      if (declaration.init) {
        const entry = binding.defs[0]?.name.parent;
        if (declaration.id.type === "Identifier") values.push({ value: declaration.init });
        else if (entry?.type === "Property" && entry.parent === declaration.id)
          values.push({ value: entry });
      }
      return values;
    }

    function resolve(node: ESTree.Node): ESTree.Node {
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
        value = latest.value;
      }
      return value;
    }

    function isNamespace(node: ESTree.Node) {
      const receiver = resolve(node);
      if (receiver.type !== "Identifier") return false;
      const declaration = declarationOf(receiver);
      return declaration?.type === "ImportNamespaceSpecifier" && fromToolSchema(declaration);
    }

    function isCache(callee: ESTree.Node): boolean {
      const target = resolve(callee);
      if (target.type === "MemberExpression")
        return propertyName(target) === "cacheToolSchema" && isNamespace(target.object);
      if (target.type === "Property" && target.parent.type === "ObjectPattern") {
        if (propertyName(target) !== "cacheToolSchema") return false;
        const parent = target.parent.parent;
        if (parent.type === "AssignmentExpression") return isNamespace(parent.right);
        return parent.type === "VariableDeclarator" && !!parent.init && isNamespace(parent.init);
      }
      if (target.type !== "Identifier") return false;
      const definition = bindingOf(target)?.defs[0];
      if (!definition) return target.name === "cacheToolSchema";
      const declaration = definition.node;
      if (declaration.type === "ImportSpecifier")
        return (
          fromToolSchema(declaration) &&
          Option.getOrUndefined(getPropertyName(declaration.imported)) === "cacheToolSchema"
        );
      const write = sources(target)[0]?.logical;
      if (!write || !isCache(write.left)) return false;
      // A genuine helper is truthy. Only &&= can replace it.
      if (write.operator === "&&=") return isCache(write.right);
      return write.operator === "||=" || write.operator === "??=";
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
      let subject = resolve(node);
      const seen = new Set<ESTree.Node>();
      let value = truthy;
      while (subject.type === "UnaryExpression" && subject.operator === "!") {
        if (seen.has(subject)) return guards;
        seen.add(subject);
        value = !value;
        subject = resolve(subject.argument);
      }
      const comparison = definednessTest(subject);
      if (comparison?.operator === "===") value = !value;
      const test = comparison?.left ?? subject;
      // A saved expression has one result. Distinct calls must not share a fact by spelling.
      let key = "expression" + subject.start;
      if (test.type === "Identifier") {
        const binding = bindingOf(test);
        const definition = binding?.defs[0];
        if (!binding || (definition?.type !== "Parameter" && definition?.type !== "Variable"))
          return guards;
        const writes = binding.references.filter((ref) => ref.isWrite() && !ref.init);
        if (writes.some((ref) => ref.from.variableScope !== binding.scope.variableScope))
          return guards;
        const position = comparison ? subject.start : test.start;
        const version =
          writes.findLast((ref) => ref.writeExpr && ref.writeExpr.end <= position)?.identifier ??
          definition.name;
        key = (comparison ? "defined" : "truthy") + version.start;
      }
      const known = guards.get(key);
      if (known !== undefined) return known === value ? guards : undefined;
      const facts = new Map(guards).set(key, value);
      const write = subject.type === "Identifier" && sources(subject)[0]?.logical;
      if (!write) return facts;
      // Keep the new binding's fact even when it also constrains the earlier value.
      const rhs = write.right;
      if (write.operator === "&&=" && (value || (rhs.type === "Literal" && rhs.value === true)))
        return assume(facts, write.left, value);
      if (write.operator === "||=" && (!value || (rhs.type === "Literal" && rhs.value === false)))
        return assume(facts, write.left, value);
      if (write.operator === "??=") {
        const previous = resolve(write.left);
        if (
          definednessTest(previous) ||
          (previous.type === "UnaryExpression" && previous.operator === "!")
        )
          return assume(facts, write.left, value);
      }
      return facts;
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
      part: "options" | "schema" | { property: string },
      guards: Guards = new Map(),
    ): Guards | undefined {
      const value = Option.getOrUndefined(unwrapExpression(node));
      if (!value || visiting.has(value)) return guards;
      const field = typeof part === "object" ? part.property : part === "options" ? key : undefined;
      function checkProperty(property: ESTree.Node, selected: Guards) {
        const missing = check(property, key, "schema", selected);
        return part === "options" ? undefined : missing;
      }
      visiting.add(value);
      let remaining: Guards | undefined = guards;
      if (value.type === "Identifier") {
        let pending: Guards | undefined = guards;
        let missing: Guards | undefined;
        for (const source of sources(value, field)) {
          const write = source.logical;
          if (
            (source.property || part === "schema") &&
            (write?.operator === "||=" || write?.operator === "??=")
          ) {
            const fallback = check(write.left, key, "schema", pending);
            if (fallback) missing = join(missing, checkProperty(write.right, fallback));
            pending = undefined;
            break;
          }
          const selected = source.test ? assume(pending, source.test, !source.alternate) : pending;
          if (selected) {
            const result = source.property
              ? checkProperty(source.value, selected)
              : check(source.value, key, part, selected);
            missing = join(missing, result);
          }
          pending = source.test ? assume(pending, source.test, !!source.alternate) : undefined;
          if (!pending) break;
        }
        remaining = join(missing, pending);
      } else if (value.type === "MemberExpression") {
        const property = propertyName(value);
        if (property && part === "schema")
          remaining = check(value.object, key, { property }, guards);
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
      } else if (field !== undefined && value.type === "ObjectExpression") {
        for (const property of value.properties.toReversed()) {
          if (property.type === "SpreadElement") {
            remaining = check(property.argument, key, part, remaining);
            if (!remaining) break;
          } else if (propertyName(property) === field) {
            remaining = checkProperty(property.value, remaining);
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
          (!cache || sourceCode.getScope(value).variableScope.block.type !== "Program") &&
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
