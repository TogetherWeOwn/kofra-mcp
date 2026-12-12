import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

function propertyName(node: Extract<ESTree.Node, { type: "Property" | "MemberExpression" }>) {
  const key = node.type === "MemberExpression" ? node.property : node.key;
  if (node.computed && key.type !== "Literal") return;
  return Option.getOrUndefined(getPropertyName(key));
}

function assignmentTarget(node: ESTree.Node) {
  let target = node;
  while (target.parent && Option.getOrUndefined(unwrapExpression(target.parent)) === node)
    target = target.parent;
  return target;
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
          const target = assignmentTarget(member);
          assignment = target.parent ?? undefined;
          if (assignment?.type !== "AssignmentExpression" || assignment.left !== target) continue;
        }
        if (assignment?.type !== "AssignmentExpression" || assignment.end > node.start) continue;
        // A logical write is an expression inside its enclosing branch. Its left
        // operand reads the binding before the write, just like a self-reference.
        let value: ESTree.Node = assignment.right;
        if (assignment.left.type === "ObjectPattern")
          value = assignmentTarget(ref.identifier).parent ?? assignment;
        else if (
          assignment.operator === "&&=" ||
          assignment.operator === "||=" ||
          assignment.operator === "??="
        )
          value = assignment;
        const source = { value, property };
        const statement = assignment.parent;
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

    type Helper = "namespace" | "cache" | "otherTruthy" | "empty";

    function helperKind(node: ESTree.Node): Helper | undefined {
      const target = resolve(node);
      const latest = target.type === "Identifier" ? sources(target)[0] : undefined;
      const write = latest?.value ?? target;
      if (write.type === "AssignmentExpression") {
        const previous = helperKind(write.left);
        if (!previous) return;
        const replace = write.operator === "&&=" ? previous !== "empty" : previous === "empty";
        if (!replace) return previous;
        const next = helperKind(write.right);
        // A guarded replacement must preserve the helper on both paths.
        return latest?.test && previous !== next ? undefined : next;
      }
      if (
        target.type === "ArrowFunctionExpression" ||
        target.type === "FunctionExpression" ||
        target.type === "ObjectExpression"
      )
        return "otherTruthy";
      if (target.type === "Literal" && target.value === null) return "empty";
      if (target.type === "MemberExpression" || target.type === "Property") {
        if (propertyName(target) !== "cacheToolSchema") return;
        let receiver: ESTree.Node | null = null;
        if (target.type === "MemberExpression") receiver = target.object;
        else if (target.parent.type === "ObjectPattern") {
          const parent = target.parent.parent;
          if (parent.type === "AssignmentExpression") receiver = parent.right;
          if (parent.type === "VariableDeclarator") receiver = parent.init;
        }
        if (receiver && helperKind(receiver) === "namespace") return "cache";
        return;
      }
      if (target.type !== "Identifier") return;
      const declaration = declarationOf(target);
      if (!declaration) {
        if (target.name === "undefined") return "empty";
        if (target.name === "cacheToolSchema") return "cache";
        return;
      }
      if (declaration.type === "ImportNamespaceSpecifier" && fromToolSchema(declaration))
        return "namespace";
      if (
        declaration.type === "ImportSpecifier" &&
        fromToolSchema(declaration) &&
        Option.getOrUndefined(getPropertyName(declaration.imported)) === "cacheToolSchema"
      )
        return "cache";
      if (declaration.type === "FunctionDeclaration") return "otherTruthy";
      if (declaration.type === "VariableDeclarator" && !declaration.init && !latest) return "empty";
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
      const write = subject.type === "Identifier" ? sources(subject)[0]?.value : subject;
      if (write?.type !== "AssignmentExpression") return facts;
      // Keep the new binding's fact even when it also constrains the earlier value.
      const rhs = resolve(write.right);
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
      onPresent?: (path: Guards) => void,
    ): Guards | undefined {
      const value = Option.getOrUndefined(unwrapExpression(node));
      if (!value || visiting.has(value)) return guards;
      const field = typeof part === "object" ? part.property : part === "options" ? key : undefined;
      function visit(child: ESTree.Node, path: Guards, selection = part) {
        return check(child, key, selection, path, onPresent);
      }
      function checkProperty(property: ESTree.Node, selected: Guards) {
        const missing = visit(property, selected, "schema");
        return part === "options" ? undefined : missing;
      }
      visiting.add(value);
      let remaining: Guards | undefined = guards;
      if (value.type === "Identifier") {
        let pending: Guards | undefined = guards;
        let missing: Guards | undefined;
        for (const source of sources(value, field)) {
          const selected = source.test ? assume(pending, source.test, !source.alternate) : pending;
          if (selected) {
            const result = source.property
              ? checkProperty(source.value, selected)
              : visit(source.value, selected);
            missing = join(missing, result);
          }
          pending = source.test ? assume(pending, source.test, !!source.alternate) : undefined;
          if (!pending) break;
        }
        if (
          pending &&
          onPresent &&
          value.name !== "undefined" &&
          declarationOf(value)?.type !== "VariableDeclarator"
        )
          onPresent(pending);
        remaining = join(missing, pending);
      } else if (value.type === "MemberExpression") {
        const property = propertyName(value);
        if (property && part === "schema") remaining = visit(value.object, guards, { property });
      } else if (
        part === "schema" &&
        value.type === "AssignmentExpression" &&
        value.operator === "&&="
      ) {
        // The old schema only decides whether the replacement runs. It cannot reach registration.
        let present: Guards | undefined;
        const absent = check(value.left, key, "schema", guards, (path) => {
          present = join(present, path);
        });
        remaining = join(absent, present && visit(value.right, present));
      } else if (
        value.type === "ConditionalExpression" ||
        (value.type === "LogicalExpression" && value.operator === "&&") ||
        (value.type === "AssignmentExpression" && value.operator === "&&=")
      ) {
        const conditional = value.type === "ConditionalExpression";
        const test = conditional ? value.test : value.left;
        const yes = assume(guards, test, true);
        const no = assume(guards, test, false);
        const onTrue = yes && visit(conditional ? value.consequent : value.right, yes);
        const onFalse = conditional && no ? visit(value.alternate, no) : no;
        remaining = join(onTrue, onFalse);
      } else if (field !== undefined && value.type === "ObjectExpression") {
        for (const property of value.properties.toReversed()) {
          if (property.type === "SpreadElement") {
            remaining = visit(property.argument, remaining);
            if (!remaining) break;
          } else if (propertyName(property) === field) {
            remaining = checkProperty(property.value, remaining);
            break;
          }
        }
      } else if (
        part === "schema" &&
        (value.type === "LogicalExpression" ||
          (value.type === "AssignmentExpression" &&
            (value.operator === "||=" || value.operator === "??=")))
      ) {
        const fallback = visit(value.left, guards);
        const right = fallback && assume(fallback, value.left, false);
        remaining = right && visit(value.right, right);
      } else if (part === "schema" && value.type === "CallExpression") {
        const cache = helperKind(value.callee) === "cache";
        if (cache || onPresent) remaining = undefined;
        if (onPresent) onPresent(guards);
        else if (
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
