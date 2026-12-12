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

type LogicalOperator = "&&=" | "||=" | "??=" | "||" | "??";

function isLogicalOperator(operator: string): operator is LogicalOperator {
  return (
    operator === "&&=" ||
    operator === "||=" ||
    operator === "??=" ||
    operator === "||" ||
    operator === "??"
  );
}

function bindingEntry(node: ESTree.Node) {
  const parent = assignmentTarget(node).parent;
  return parent?.type === "AssignmentPattern" ? parent.parent : parent;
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

    type Helper = "namespace" | "cache" | "otherTruthy" | "empty" | "unknown";

    const empty = new Set<Helper>(["empty"]);
    const unknown = new Set<Helper>(["unknown"]);

    function helperResult(
      expression: ESTree.AssignmentExpression | ESTree.LogicalExpression,
      guards: Guards,
    ) {
      const { operator } = expression;
      if (operator === "=") return { assigned: true, retained: new Set<Helper>() };
      if (!isLogicalOperator(operator)) return;
      const previous = helperKind(expression.left, guards);
      if (previous.has("unknown")) return;
      const retained =
        operator === "&&=" ? previous.intersection(empty) : previous.difference(empty);
      const assigned =
        retained.size === previous.size ? false : retained.size === 0 ? true : undefined;
      return { assigned, retained };
    }

    // A captured assignment also writes its own target, unless an outer operator skips it.
    function writeStatement(write: ESTree.AssignmentExpression) {
      let expression = assignmentTarget(write);
      while (
        expression.parent?.type === "AssignmentExpression" &&
        expression.parent.right === expression
      ) {
        const executed = helperResult(expression.parent, new Map())?.assigned;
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
      const definition = binding?.defs[0];
      const declaration = definition?.node;
      if (!binding || !definition || declaration?.type !== "VariableDeclarator") return [];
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
          value = bindingEntry(ref.identifier) ?? assignment;
        else if (isLogicalOperator(assignment.operator)) value = assignment;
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
        const entry = bindingEntry(definition.name);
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

    function helperKind(node: ESTree.Node, guards: Guards): Set<Helper> {
      const target = resolve(node);
      if (target.type === "ConditionalExpression") {
        const yes = assume(guards, target.test, true);
        const no = assume(guards, target.test, false);
        const choices = yes ? helperKind(target.consequent, yes) : new Set<Helper>();
        return no ? choices.union(helperKind(target.alternate, no)) : choices;
      }
      if (target.type === "AssignmentExpression" || target.type === "LogicalExpression") {
        const result = helperResult(target, guards);
        if (!result) return unknown;
        if (result.assigned === false) return result.retained;
        const assigned = helperKind(target.right, guards);
        return result.retained.union(assigned);
      }
      if (
        target.type === "ArrowFunctionExpression" ||
        target.type === "FunctionExpression" ||
        target.type === "ObjectExpression"
      )
        return new Set(["otherTruthy"]);
      if (target.type === "Literal" && target.value === null) return empty;
      if (target.type === "MemberExpression" || target.type === "Property") {
        if (propertyName(target) !== "cacheToolSchema") return unknown;
        const receiver = receiverOf(target);
        if (receiver && onlyHelper(receiver, guards, "namespace")) return new Set(["cache"]);
        return unknown;
      }
      if (target.type !== "Identifier") return unknown;
      const declaration = declarationOf(target);
      if (!declaration) {
        if (target.name === "undefined") return empty;
        if (target.name === "cacheToolSchema") return new Set(["cache"]);
        return unknown;
      }
      if (declaration.type === "ImportNamespaceSpecifier" && fromToolSchema(declaration))
        return new Set(["namespace"]);
      if (
        declaration.type === "ImportSpecifier" &&
        fromToolSchema(declaration) &&
        Option.getOrUndefined(getPropertyName(declaration.imported)) === "cacheToolSchema"
      )
        return new Set(["cache"]);
      if (declaration.type === "FunctionDeclaration") return new Set(["otherTruthy"]);
      if (declaration.type === "VariableDeclarator") {
        // Keep the empty path distinct until a logical assignment supplies its fallback.
        const kinds = new Set<Helper>();
        const pending = eachSource(target, undefined, guards, ({ value }, path) => {
          if (value === target) kinds.add("unknown");
          else for (const kind of helperKind(value, path)) kinds.add(kind);
        });
        if (pending) kinds.add("empty");
        return kinds;
      }
      return unknown;
    }

    function onlyHelper(node: ESTree.Node, guards: Guards, expected: Helper) {
      const kinds = helperKind(node, guards);
      return kinds.size === 1 && kinds.has(expected);
    }

    function booleanOperand(node: ESTree.Node) {
      if (node.type !== "CallExpression" || node.arguments.length !== 1) return;
      const callee = resolve(node.callee);
      if (callee.type === "Identifier") {
        if (callee.name === "Boolean" && !declarationOf(callee)) return node.arguments[0];
        return;
      }
      if (
        (callee.type !== "MemberExpression" && callee.type !== "Property") ||
        propertyName(callee) !== "Boolean"
      )
        return;
      const receiver = receiverOf(callee);
      const global = receiver && resolve(receiver);
      if (global?.type === "Identifier" && global.name === "globalThis" && !declarationOf(global))
        return node.arguments[0];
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
      while (!seen.has(subject)) {
        seen.add(subject);
        if (subject.type === "UnaryExpression" && subject.operator === "!") {
          value = !value;
          subject = resolve(subject.argument);
        } else {
          const operand = booleanOperand(subject);
          if (!operand) break;
          subject = resolve(operand);
        }
      }
      const comparison = definednessTest(subject);
      if (comparison?.operator === "===") value = !value;
      const test = comparison?.left ?? subject;
      // A destructured schema is captured at the write, even if the receiver changes later.
      const capture = comparison === subject ? resolve(test) : subject;
      // A saved expression has one result. Distinct calls must not share a fact by spelling.
      let key = "expression" + subject.start;
      const captured =
        capture.type === "Property" ||
        capture.type === "LogicalExpression" ||
        capture.type === "ConditionalExpression";
      if (captured) key = (comparison ? "defined" : "truthy") + capture.start;
      else if (test.type === "Identifier") {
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
      if (captured && !visiting.has(capture)) {
        // Test the value at the capture site. False and null are both defined.
        const field = capture.type === "Property" ? propertyName(capture) : undefined;
        let selected: Guards | undefined;
        const missing = check(
          capture,
          field === "inputSchema" || field === "outputSchema" ? field : undefined,
          (kind, path) => {
            if ((!!comparison || kind === "truthy") === value) selected = join(selected, path);
          },
          facts,
        );
        return value ? selected : join(selected, missing);
      }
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

    type SchemaKey = "inputSchema" | "outputSchema";
    type Selection =
      | "options"
      | "schema"
      | ((kind: "truthy" | "falsy" | "null", path: Guards) => void)
      | { property: string; next: Selection; missing: Guards | undefined };

    // Return the paths that still need a schema. A fallback or earlier spread only applies there.
    function check(
      node: ESTree.Node,
      key: SchemaKey | undefined,
      part: Selection,
      guards: Guards = new Map(),
    ): Guards | undefined {
      const value = Option.getOrUndefined(unwrapExpression(node));
      if (!value || visiting.has(value)) return guards;
      const field = typeof part === "object" ? part.property : part === "options" ? key : undefined;
      function visit(child: ESTree.Node, path: Guards, selection = part) {
        return check(child, key, selection, path);
      }
      function read(child: ESTree.Node, path: Guards, next: Selection, property?: string) {
        if (!property) return visit(child, path, next);
        const projection: Selection = { property, next, missing: undefined };
        const absent = visit(child, path, projection);
        return join(absent, projection.missing);
      }
      function checkProperty(property: ESTree.Node, selected: Guards) {
        // An own key stops the spread search even when its value is undefined.
        if (typeof part === "object") {
          part.missing = join(part.missing, visit(property, selected, part.next));
        } else visit(property, selected, "schema");
        return undefined;
      }
      // Probe the whole operand before selecting a field. False survives ?? but
      // not ||, and only undefined activates a destructuring default.
      function logical(
        left: ESTree.Node,
        right: ESTree.Node,
        operator: LogicalOperator | "default",
        property?: string,
      ) {
        let retained: Guards | undefined;
        let skipped: Guards | undefined;
        let replace: Guards | undefined;
        const missing = read(
          left,
          guards,
          (kind, path) => {
            const assign =
              operator === "&&="
                ? kind === "truthy"
                : operator === "||" || operator === "||="
                  ? kind !== "truthy"
                  : operator !== "default" && kind === "null";
            if (assign) replace = join(replace, path);
            else if (typeof part === "function") part(kind, path);
            else if (kind === "truthy") retained = join(retained, path);
            else skipped = join(skipped, path);
          },
          property,
        );
        if (operator === "&&=") skipped = join(skipped, missing);
        else replace = join(replace, missing);
        return join(
          skipped,
          join(retained && read(left, retained, part, property), replace && visit(right, replace)),
        );
      }

      function unknownValue(path: Guards) {
        let target = part;
        while (typeof target === "object") target = target.next;
        if (typeof target === "function") {
          target("truthy", path);
          if (!key) target("falsy", path);
        }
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
          value.name !== "undefined" &&
          declarationOf(value)?.type !== "VariableDeclarator"
        )
          unknownValue(pending);
        remaining = join(missing, pending);
      } else if (value.type === "MemberExpression" || value.type === "Property") {
        const property = propertyName(value);
        const receiver = receiverOf(value);
        if (property && receiver) {
          remaining =
            value.type === "Property" && value.value.type === "AssignmentPattern"
              ? logical(receiver, value.value.right, "default", property)
              : read(receiver, guards, part, property);
        }
      } else if (
        typeof part === "function" &&
        (value.type === "BinaryExpression" ||
          (value.type === "UnaryExpression" && value.operator === "!") ||
          booleanOperand(value))
      ) {
        const yes = assume(guards, value, true);
        const no = assume(guards, value, false);
        if (yes) part("truthy", yes);
        if (no) part("falsy", no);
        remaining = undefined;
      } else if (
        !key &&
        value.type === "CallExpression" &&
        !onlyHelper(value.callee, guards, "cache")
      ) {
        // A flag from an opaque call can be falsy or absent, unlike a schema object.
        unknownValue(guards);
      } else if (
        typeof part === "function" &&
        (value.type === "ObjectExpression" ||
          value.type === "Literal" ||
          value.type === "CallExpression")
      ) {
        if (value.type !== "Literal" || value.value) part("truthy", guards);
        else part(value.value === null ? "null" : "falsy", guards);
        remaining = undefined;
      } else if (value.type === "AssignmentExpression" && value.operator === "=") {
        remaining = visit(value.right, guards);
      } else if (
        (value.type === "AssignmentExpression" || value.type === "LogicalExpression") &&
        isLogicalOperator(value.operator)
      ) {
        remaining = logical(value.left, value.right, value.operator);
      } else if (
        value.type === "ConditionalExpression" ||
        (value.type === "LogicalExpression" && value.operator === "&&")
      ) {
        const conditional = value.type === "ConditionalExpression";
        const test = conditional ? value.test : value.left;
        const yes = assume(guards, test, true);
        const no = assume(guards, test, false);
        const onTrue = yes && visit(conditional ? value.consequent : value.right, yes);
        let onFalse = conditional && no ? visit(value.alternate, no) : no;
        if (!conditional && no && typeof part === "function") {
          // A short-circuited && returns its left operand, including false and null.
          onFalse = visit(test, no, (kind, path) => {
            if (kind !== "truthy") part(kind, path);
          });
        }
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
      } else if (part === "schema" && value.type === "CallExpression") {
        const cache = onlyHelper(value.callee, guards, "cache");
        remaining = undefined;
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
