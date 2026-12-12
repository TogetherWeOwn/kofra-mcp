import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

function propertyName(node: Extract<ESTree.Node, { type: "Property" | "MemberExpression" }>) {
  const key = node.type === "MemberExpression" ? node.property : node.key;
  if (node.computed && key.type !== "Literal") return;
  return Option.getOrUndefined(getPropertyName(key));
}

function receiverOf(node: Extract<ESTree.Node, { type: "Property" | "MemberExpression" }>) {
  if (node.type === "MemberExpression") return node.object;
  if (node.parent.type !== "ObjectPattern") return;
  const parent = node.parent.parent;
  if (parent.type === "AssignmentExpression") return parent.right;
  if (parent.type === "VariableDeclarator") return parent.init;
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

    function assignmentResult(write: ESTree.AssignmentExpression, guards: Guards) {
      if (write.operator === "=") return { assigned: true };
      const previous = helperKind(write.left, guards);
      if (!previous) return;
      if (write.operator === "&&=") return { assigned: previous !== "empty", previous };
      if (write.operator === "||=" || write.operator === "??=")
        return { assigned: previous === "empty", previous };
    }

    // A captured assignment also writes its own target, unless an outer operator skips it.
    function writeStatement(write: ESTree.AssignmentExpression) {
      let expression = assignmentTarget(write);
      while (
        expression.parent?.type === "AssignmentExpression" &&
        expression.parent.right === expression
      ) {
        const executed = assignmentResult(expression.parent, new Map())?.assigned;
        if (executed === false) return;
        if (executed === undefined) break;
        expression = assignmentTarget(expression.parent);
      }
      const parent = expression.parent;
      return parent?.type === "VariableDeclarator" && parent.init === expression
        ? parent.parent
        : parent;
    }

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
        const statement = writeStatement(assignment);
        if (!statement) continue;
        if (
          (statement.type === "ExpressionStatement" || statement.type === "VariableDeclaration") &&
          statement.parent === block
        ) {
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

    function eachSource(
      node: ESTree.Node,
      field: string | undefined,
      guards: Guards,
      visit: (source: Source, path: Guards) => void,
    ) {
      let pending: Guards | undefined = guards;
      for (const source of sources(node, field)) {
        const selected = source.test ? assume(pending, source.test, !source.alternate) : pending;
        if (selected) visit(source, selected);
        if (!source.test) return;
        pending = assume(pending, source.test, !!source.alternate);
        if (!pending) return;
      }
      return pending;
    }

    type Helper = "namespace" | "cache" | "otherTruthy" | "empty";

    function helperKind(node: ESTree.Node, guards: Guards): Helper | undefined {
      const target = resolve(node);
      if (target.type === "AssignmentExpression") {
        const result = assignmentResult(target, guards);
        return result?.assigned ? helperKind(target.right, guards) : result?.previous;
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
        const receiver = receiverOf(target);
        if (receiver && helperKind(receiver, guards) === "namespace") return "cache";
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
      if (declaration.type === "VariableDeclarator") {
        const kinds = new Set<Helper | undefined>();
        const pending = eachSource(target, undefined, guards, ({ value }, path) => {
          kinds.add(value === target ? undefined : helperKind(value, path));
        });
        if (pending) kinds.add("empty");
        if (kinds.size === 1) return kinds.values().next().value;
        // A later &&= can restore the cache even when different functions reach it.
        if (kinds.size && !kinds.has("empty") && !kinds.has(undefined)) return "otherTruthy";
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
      const source = subject.type === "Identifier" ? sources(subject)[0] : undefined;
      const write = source?.value ?? subject;
      if (write.type !== "AssignmentExpression") return facts;
      if (
        source?.test &&
        source.alternate !== undefined &&
        (write.operator === "&&=" || write.operator === "||=")
      ) {
        const branch = assume(facts, source.test, !source.alternate);
        if (!branch || !assume(branch, write.left, write.operator === "&&="))
          return assume(facts, write.left, value);
      }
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

    type Selection =
      | "options"
      | "schema"
      | "truthy"
      | "defined"
      | { property: string; next: Selection };

    // Return the paths that still need a schema. A fallback or earlier spread only applies there.
    function check(
      node: ESTree.Node,
      key: string,
      part: Selection,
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
        const missing = visit(property, selected, typeof part === "object" ? part.next : "schema");
        return part === "options" ? undefined : missing;
      }
      visiting.add(value);
      let remaining: Guards | undefined = guards;
      if (value.type === "Identifier") {
        let missing: Guards | undefined;
        const pending = eachSource(value, field, guards, (source, selected) => {
          const result = source.property
            ? checkProperty(source.value, selected)
            : visit(source.value, selected);
          missing = join(missing, result);
        });
        if (
          pending &&
          onPresent &&
          value.name !== "undefined" &&
          declarationOf(value)?.type !== "VariableDeclarator"
        )
          onPresent(pending);
        remaining = join(missing, pending);
      } else if (value.type === "MemberExpression" || value.type === "Property") {
        const property = propertyName(value);
        const receiver = receiverOf(value);
        if (property && receiver) remaining = visit(receiver, guards, { property, next: part });
      } else if (
        (part === "truthy" || part === "defined") &&
        (value.type === "ObjectExpression" || value.type === "Literal")
      ) {
        if (
          value.type === "ObjectExpression" ||
          (part === "defined" ? value.value !== null : Boolean(value.value))
        ) {
          onPresent?.(guards);
          remaining = undefined;
        }
      } else if (value.type === "AssignmentExpression" && value.operator === "=") {
        remaining = visit(value.right, guards);
      } else if (
        (value.type === "AssignmentExpression" && value.operator === "&&=") ||
        (field !== undefined &&
          ((value.type === "AssignmentExpression" &&
            (value.operator === "||=" || value.operator === "??=")) ||
            (value.type === "LogicalExpression" && value.operator !== "&&")))
      ) {
        // An existing options object prevents a fallback even when it lacks this field.
        let present: Guards | undefined;
        const absent = check(
          value.left,
          key,
          part === "schema"
            ? "schema"
            : value.operator === "??=" || value.operator === "??"
              ? "defined"
              : "truthy",
          guards,
          (path) => {
            present = join(present, path);
          },
        );
        remaining =
          value.operator === "&&="
            ? join(absent, present && visit(value.right, present))
            : join(present && visit(value.left, present), absent && visit(value.right, absent));
      } else if (
        value.type === "ConditionalExpression" ||
        (value.type === "LogicalExpression" && value.operator === "&&")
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
        value.type === "LogicalExpression" ||
        (value.type === "AssignmentExpression" &&
          (value.operator === "||=" || value.operator === "??="))
      ) {
        const fallback = visit(value.left, guards);
        const right = fallback && assume(fallback, value.left, false);
        remaining = right && visit(value.right, right);
      } else if (part === "schema" && value.type === "CallExpression") {
        const cache = helperKind(value.callee, guards) === "cache";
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
