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

function discardedRead(node: ESTree.Node, name: string) {
  const receiver = assignmentTarget(node);
  const member = receiver.parent;
  if (
    member?.type !== "MemberExpression" ||
    member.object !== receiver ||
    propertyName(member) !== name
  )
    return false;
  const use = assignmentTarget(member).parent;
  return (
    use?.type === "ExpressionStatement" ||
    (use?.type === "UnaryExpression" && use.operator === "void")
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

function writeGuard(statement: ESTree.Node, block: ESTree.Node | null) {
  if (
    (statement.type === "ExpressionStatement" || statement.type === "VariableDeclaration") &&
    statement.parent === block
  )
    return {};
  const body = statement.parent?.type === "BlockStatement" ? statement.parent : statement;
  const branch = body.parent;
  if (branch?.type === "IfStatement" && branch.parent === block)
    return { test: branch.test, alternate: branch.alternate === body };
}

function expressionKey(node: ESTree.Node) {
  return "expression" + node.start + ":" + node.end;
}

function captureKey(value: ESTree.Node, defined: boolean) {
  if (
    value.type === "Property" ||
    value.type === "LogicalExpression" ||
    (value.type === "AssignmentExpression" && value.operator === "??=") ||
    value.type === "ConditionalExpression"
  )
    return (defined ? "defined" : "truthy") + value.start + ":" + value.end;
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

    function parameterType(node: ESTree.Node) {
      if (node.type !== "Identifier") return;
      const definition = bindingOf(node)?.defs[0];
      if (definition?.type === "Parameter" && definition.name.type === "Identifier")
        return definition.name.typeAnnotation?.typeAnnotation;
    }

    function objectParameter(node: ESTree.Node) {
      const annotation = parameterType(node);
      return (
        annotation?.type === "TSObjectKeyword" ||
        (annotation?.type === "TSTypeLiteral" &&
          annotation.members.some(
            (member) => member.type === "TSPropertySignature" && !member.optional,
          ))
      );
    }

    // Before capture, runtime uses must be the next alias or discarded reads of this data property.
    // An absent key (null) triggers a destructuring default. An unknown key may not.
    function literalMember(receiver: ESTree.Node, name: string) {
      let object = Option.getOrUndefined(unwrapExpression(receiver));
      while (object?.type === "Identifier") {
        const source = object;
        const binding = bindingOf(source);
        const declaration = binding?.defs[0]?.node;
        if (
          declaration?.type !== "VariableDeclarator" ||
          declaration.id.type !== "Identifier" ||
          !declaration.init ||
          declaration.init.end > source.start ||
          binding?.references.some(
            (ref) =>
              !ref.init &&
              ref.identifier !== source &&
              ref.identifier.start < receiver.start &&
              ref.identifier.parent?.type !== "TSTypeQuery" &&
              !discardedRead(ref.identifier, name),
          )
        )
          return;
        object = Option.getOrUndefined(unwrapExpression(declaration.init));
      }
      if (object?.type !== "ObjectExpression") return;
      for (const property of object.properties.toReversed()) {
        if (property.type === "SpreadElement" || !propertyName(property)) return;
        if (propertyName(property) === name)
          return property.kind === "init" ? property.value : undefined;
      }
      return null;
    }

    type StringValue = "string" | "stringOrUndefined" | "stringOrNullish" | "unknown";
    const stringValues = new Map<string, StringValue>();
    function stringReceiver(
      node: ESTree.Node,
      field?: string,
      absentRecord: StringValue = "stringOrUndefined",
    ): StringValue {
      const source = resolve(node);
      // The same saved expression can occur on both sides of each successive choice.
      const site = source.type === "ObjectExpression" ? node : source;
      const key = site.start + ":" + site.end + ":" + absentRecord + ":" + (field ?? "");
      const known = stringValues.get(key);
      if (known !== undefined) return known;
      stringValues.set(key, "unknown");
      const result = stringValue(node, source, field, absentRecord);
      stringValues.set(key, result);
      return result;
    }

    function stringChoice(left: StringValue, right: StringValue): StringValue {
      if (left === "unknown" || right === "unknown") return "unknown";
      if (left === "stringOrNullish" || right === "stringOrNullish") return "stringOrNullish";
      return left === right ? left : "stringOrUndefined";
    }

    function stringDefault(value: StringValue, fallback: ESTree.Node) {
      return value === "string" || value === "unknown" ? value : stringReceiver(fallback);
    }

    function stringBinding(node: ESTree.Node): StringValue {
      if (parameterType(node)?.type === "TSStringKeyword") return "string";
      const declaration = declarationOf(node);
      if (
        declaration?.type !== "VariableDeclarator" ||
        declaration.id.type !== "Identifier" ||
        declaration.parent.type !== "VariableDeclaration" ||
        declaration.parent.kind !== "let" ||
        declaration.parent.parent?.type !== "BlockStatement" ||
        declaration.end > node.start ||
        sourceCode.getScope(declaration).variableScope !== sourceCode.getScope(node).variableScope
      )
        return "unknown";

      // The initializer reaches the read only on paths left open by later writes.
      let value: StringValue | undefined;
      const pending = eachSource(node, undefined, new Map(), (write) => {
        const next =
          write.test && write.alternate === undefined ? "unknown" : stringReceiver(write.value);
        value = value ? stringChoice(value, next) : next;
      });
      if (pending) return value ? stringChoice(value, "stringOrUndefined") : "stringOrUndefined";
      return value ?? "unknown";
    }

    function stringValue(
      node: ESTree.Node,
      source: ESTree.Node,
      field: string | undefined,
      absentRecord: StringValue,
    ): StringValue {
      if (isUndefined(source)) return absentRecord;
      if (source.type === "Literal" && source.value === null)
        return field ? absentRecord : "stringOrNullish";
      if (
        field &&
        source.type === "LogicalExpression" &&
        source.operator === "&&" &&
        objectParameter(resolve(source.left))
      )
        return stringChoice(absentRecord, stringReceiver(source.right, field, absentRecord));
      if (source.type === "ConditionalExpression")
        return stringChoice(
          stringReceiver(source.consequent, field, absentRecord),
          stringReceiver(source.alternate, field, absentRecord),
        );
      if (field && source.type === "LogicalExpression" && source.operator === "??") {
        // A missing record selects the fallback. A missing key on a present record does not.
        const fallback = stringReceiver(source.right, field, absentRecord);
        return stringChoice(stringReceiver(source.left, field, fallback), fallback);
      }
      if (
        !field &&
        ((source.type === "LogicalExpression" && source.operator === "??") ||
          (source.type === "AssignmentExpression" &&
            source.operator === "??=" &&
            source.left.type === "Identifier"))
      )
        return stringDefault(stringReceiver(source.left), source.right);
      if (field) {
        const member = literalMember(node, field);
        if (member === null) return "stringOrUndefined";
        if (member) return stringReceiver(member);
        const type = parameterType(source);
        if (type?.type === "TSTypeLiteral") {
          for (const entry of type.members) {
            if (
              entry.type === "TSPropertySignature" &&
              !entry.computed &&
              Option.getOrUndefined(getPropertyName(entry.key)) === field &&
              entry.typeAnnotation?.typeAnnotation.type === "TSStringKeyword"
            )
              return entry.optional ? "stringOrUndefined" : "string";
          }
        }
        return "unknown";
      }
      if (source.type === "Identifier") return stringBinding(source);
      if (source.type === "Literal" && typeof source.value === "string") return "string";
      if (source.type !== "MemberExpression" && source.type !== "Property") return "unknown";
      const receiver = receiverOf(source);
      const name = propertyName(source);
      if (!receiver || !name) return "unknown";
      const member = stringReceiver(receiver, name);
      // Unlike ??, a destructuring default preserves a null property.
      if (source.type === "Property" && source.value.type === "AssignmentPattern")
        return member === "stringOrNullish"
          ? stringChoice(member, stringReceiver(source.value.right))
          : stringDefault(member, source.value.right);
      if (
        source.type === "MemberExpression" &&
        source.optional &&
        source.parent.type === "ChainExpression" &&
        member === "string"
      )
        return "stringOrUndefined";
      return member;
    }

    type Guards = ReadonlyMap<string, boolean>;
    type Source = {
      value: ESTree.Node;
      test?: ESTree.Node;
      alternate?: boolean;
      property?: boolean;
    };

    type Helper =
      | "namespace"
      | "cache"
      | "boolean"
      | "predicate"
      | "otherTruthy"
      | "null"
      | "undefined"
      | "unknown";

    const undefinedHelper = new Set<Helper>(["undefined"]);
    const nullish = new Set<Helper>(["undefined", "null"]);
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
        operator === "&&=" ? previous.intersection(nullish) : previous.difference(nullish);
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
        const guard = writeGuard(statement, block);
        values.push(guard ? { ...source, ...guard } : { ...source, test: assignment });
        if (guard && !guard.test) return values;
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

    function isUndefined(node: ESTree.Node) {
      return node.type === "Identifier" && node.name === "undefined" && !declarationOf(node);
    }

    function helperKind(node: ESTree.Node, guards: Guards): Set<Helper> {
      const target = resolve(node);
      if (target.type === "ConditionalExpression") {
        const yes = assume(guards, target.test, true);
        const no = assume(guards, target.test, false);
        const choices = yes ? helperKind(target.consequent, yes) : new Set<Helper>();
        return no ? choices.union(helperKind(target.alternate, no)) : choices;
      }
      if (
        target.type === "LogicalExpression" &&
        target.operator === "&&" &&
        objectParameter(resolve(target.left))
      ) {
        const yes = assume(guards, target.left, true);
        const kinds = yes ? helperKind(target.right, yes) : new Set<Helper>();
        return assume(guards, target.left, false) ? kinds.union(undefinedHelper) : kinds;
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
      if (target.type === "Literal" && target.value === null) return new Set(["null"]);
      if (target.type === "MemberExpression" || target.type === "Property") {
        const name = propertyName(target);
        const receiver = receiverOf(target);
        if (!name || !receiver) return unknown;
        const object = resolve(receiver);
        if (
          (name === "is" &&
            object.type === "Identifier" &&
            object.name === "Object" &&
            !declarationOf(object)) ||
          (name === "startsWith" && stringReceiver(receiver) === "string")
        )
          return new Set(["predicate"]);
        if (
          name === "Boolean" &&
          object.type === "Identifier" &&
          object.name === "globalThis" &&
          !declarationOf(object)
        )
          return new Set(["boolean"]);
        if (target.type === "Property" && object.type === "ObjectExpression") {
          const member = literalMember(receiver, name);
          if (member === undefined) return unknown;
          const kinds = member ? helperKind(member, guards) : undefinedHelper;
          // Destructuring replaces only the undefined paths, including guarded writes.
          if (target.value.type === "AssignmentPattern" && kinds.has("undefined"))
            return kinds.difference(undefinedHelper).union(helperKind(target.value.right, guards));
          return kinds;
        }
        if (name === "cacheToolSchema" && onlyHelper(receiver, guards, "namespace"))
          return new Set(["cache"]);
        return unknown;
      }
      if (target.type !== "Identifier") return unknown;
      const declaration = declarationOf(target);
      if (!declaration) {
        if (target.name === "undefined") return undefinedHelper;
        if (target.name === "Boolean") return new Set(["boolean"]);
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
        if (pending) kinds.add("undefined");
        return kinds;
      }
      return unknown;
    }

    function onlyHelper(node: ESTree.Node, guards: Guards, expected: Helper) {
      const kinds = helperKind(node, guards);
      return kinds.size === 1 && kinds.has(expected);
    }

    function booleanOperand(node: ESTree.Node, guards: Guards) {
      if (
        node.type === "CallExpression" &&
        node.arguments.length === 1 &&
        onlyHelper(node.callee, guards, "boolean")
      )
        return node.arguments[0];
    }

    function optionalReceiver(node: ESTree.Node) {
      if (node.type !== "CallExpression" || node.parent.type !== "ChainExpression") return;
      let member: ESTree.Node | undefined = node.callee;
      while (member?.type === "MemberExpression") {
        if (member.optional && objectParameter(resolve(member.object))) return member.object;
        member = Option.getOrUndefined(unwrapExpression(member.object));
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
      if (test.type !== "BinaryExpression" || (test.operator !== "!==" && test.operator !== "==="))
        return;
      if (isUndefined(test.right)) return { test, operand: test.left };
      if (isUndefined(test.left)) return { test, operand: test.right };
    }

    function booleanComparison(test: ESTree.Node, guards: Guards) {
      if (test.type !== "BinaryExpression" || (test.operator !== "===" && test.operator !== "!=="))
        return;
      const literal = test.right.type === "Literal" ? test.right : test.left;
      if (literal.type !== "Literal" || typeof literal.value !== "boolean") return;
      const operand = resolve(literal === test.right ? test.left : test.right);
      if (
        (operand.type === "UnaryExpression" && operand.operator === "!") ||
        booleanOperand(operand, guards)
      )
        return { operand, negated: (test.operator === "===") !== literal.value };
    }

    function truthTest(guards: Guards, node: ESTree.Node) {
      const initial = resolve(node);
      let subject = initial;
      const seen = new Set<ESTree.Node>();
      let inverted = false;
      while (!seen.has(subject)) {
        seen.add(subject);
        const comparison = booleanComparison(subject, guards);
        if (comparison) {
          if (comparison.negated) inverted = !inverted;
          subject = comparison.operand;
          continue;
        }
        if (subject.type === "UnaryExpression" && subject.operator === "!") {
          inverted = !inverted;
          subject = resolve(subject.argument);
        } else {
          const operand = booleanOperand(subject, guards);
          if (!operand) break;
          subject = resolve(operand);
        }
      }
      return { subject, inverted, coerced: subject !== initial };
    }

    // A write has the same implications at every subsequent read. Compute them
    // without the caller's guards, then intersect them with the current path.
    const implications = new Map<string, Guards | undefined>();
    function parameterWrite(
      assignment: ESTree.AssignmentExpression,
      block: ESTree.Node,
      truthy: boolean,
    ) {
      const statement = writeStatement(assignment);
      const guard = statement && writeGuard(statement, block);
      if (!guard) return new Map<string, boolean>();
      const initial = new Map<string, boolean>();
      const written = guard.test ? assume(initial, guard.test, !guard.alternate) : initial;
      const skipped = guard.test && assume(initial, guard.test, guard.alternate);
      return join(
        written &&
          assume(written, assignment.operator === "=" ? assignment.right : assignment, truthy),
        skipped && assume(skipped, assignment.left, truthy),
      );
    }

    function assume(guards: Guards, node: ESTree.Node, truthy: boolean): Guards | undefined {
      const { subject, inverted } = truthTest(guards, node);
      let value = truthy !== inverted;
      const comparison = definednessTest(subject);
      if (comparison?.test.operator === "===") value = !value;
      const operand = comparison?.operand ?? subject;
      const capture = comparison?.test === subject ? resolve(operand) : subject;
      if (isUndefined(capture)) return value ? undefined : guards;
      if (capture.type === "ObjectExpression") return value ? guards : undefined;
      // A known predicate returns a Boolean whenever its optional receiver is present.
      if (comparison && capture.type === "CallExpression") {
        const receiver = optionalReceiver(capture);
        if (receiver && onlyHelper(capture.callee, guards, "predicate"))
          return assume(guards, receiver, value);
      }
      const receiver = value && !comparison && optionalReceiver(subject);
      if (receiver) {
        const present = assume(guards, receiver, true);
        if (!present) return;
        guards = present;
      }
      // An optional object alias is defined exactly when its captured parameter was truthy.
      const test = comparison && objectParameter(capture) ? capture : operand;
      // A saved expression has one result. Distinct calls must not share a fact by spelling.
      let key = expressionKey(subject);
      const captured = captureKey(capture, !!comparison);
      if (captured) key = captured;
      else if (test.type === "Identifier") {
        const binding = bindingOf(test);
        const definition = binding?.defs[0];
        if (!binding || (definition?.type !== "Parameter" && definition?.type !== "Variable"))
          return guards;
        const writes = binding.references.filter((ref) => ref.isWrite() && !ref.init);
        if (writes.some((ref) => ref.from.variableScope !== binding.scope.variableScope))
          return guards;
        const position = comparison && comparison.test !== subject ? subject.start : test.start;
        const latest = writes.findLast((ref) => ref.writeExpr && ref.writeExpr.end <= position);
        const version = latest?.identifier ?? definition.name;
        key = (comparison && !objectParameter(test) ? "defined" : "truthy") + version.start;
        const assignment = latest?.writeExpr?.parent;
        const fn = definition.node;
        if (
          assignment?.type === "AssignmentExpression" &&
          assignment.left === version &&
          objectParameter(test) &&
          (fn.type === "FunctionDeclaration" ||
            fn.type === "FunctionExpression" ||
            fn.type === "ArrowFunctionExpression") &&
          fn.body
        ) {
          const outcome = key + ":" + value;
          if (!implications.has(outcome))
            implications.set(outcome, parameterWrite(assignment, fn.body, value));
          const required = implications.get(outcome);
          if (!required) return;
          const facts = new Map(guards);
          for (const [name, expected] of required) {
            if (facts.has(name) && facts.get(name) !== expected) return;
            facts.set(name, expected);
          }
          guards = facts;
        }
      }
      const known = guards.get(key);
      if (known !== undefined) return known === value ? guards : undefined;
      const facts = new Map(guards).set(key, value);
      if (captured && !visiting.has(capture)) {
        // Test the value at the capture site. False and null are both defined.
        let selected: Guards | undefined;
        const missing = probeCondition(capture, facts, (kind, path) => {
          if ((!!comparison || kind === "truthy") === value) selected = join(selected, path);
        });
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
    type Outcome = "truthy" | "falsy" | "null";
    type Probe = (kind: Outcome, path: Guards) => void;
    type Selection =
      | "options"
      | "schema"
      | Probe
      | { property: string; next: Selection; missing: Guards | undefined };

    // A guard can return false even when it selects a schema. Only the
    // captured field itself can establish that its value is a schema.
    function probeCondition(test: ESTree.Node, guards: Guards, probe: Probe) {
      const field = test.type === "Property" ? propertyName(test) : undefined;
      return check(
        test,
        field === "inputSchema" || field === "outputSchema" ? field : undefined,
        probe,
        guards,
      );
    }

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
      function checkWrite(write: ESTree.Node, selected: Guards) {
        if (!field || write.type !== "AssignmentExpression" || write.operator !== "&&=")
          return checkProperty(write, selected);
        const left = Option.getOrUndefined(unwrapExpression(write.left));
        if (left?.type !== "MemberExpression") return checkProperty(write, selected);
        // A skipped &&= keeps an absent key absent. Only an own undefined
        // masks an earlier spread and activates a destructuring default.
        let assigned: Guards | undefined;
        const prior: Selection = {
          property: field,
          missing: undefined,
          next(kind, path) {
            if (kind === "truthy") assigned = join(assigned, path);
            else if (typeof part === "object" && typeof part.next === "function")
              part.next(kind, path);
          },
        };
        const absent = visit(left.object, selected, prior);
        if (assigned) checkProperty(write.right, assigned);
        if (typeof part === "object") part.missing = join(part.missing, prior.missing);
        return absent;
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

      function branches(test: ESTree.Node, shortCircuit: Probe | undefined) {
        const { subject, inverted, coerced } = truthTest(guards, test);
        const saved = captureKey(subject, false);
        if (!saved) {
          const yes = assume(guards, test, true);
          let no = assume(guards, test, false);
          if (shortCircuit && no) {
            no = probeCondition(test, no, (kind, path) => {
              if (kind !== "truthy") shortCircuit(kind, path);
            });
          }
          return { yes, no };
        }

        // Probe a saved condition once. Combine equal short-circuit values so
        // each additional guard adds a bounded number of visits.
        const outcomes: Partial<Record<Outcome, Guards>> = {};
        const missing = probeCondition(subject, guards, (kind, path) => {
          outcomes[kind] = join(outcomes[kind], path) ?? path;
        });
        const known = guards.get(saved);
        const fact = (path: Guards | undefined, truthy: boolean) =>
          path && (known === undefined || known === truthy)
            ? new Map(path).set(saved, truthy)
            : undefined;
        const yes = fact(outcomes.truthy, true);
        if (shortCircuit && !coerced) {
          for (const kind of ["falsy", "null"] as const) {
            const path = fact(outcomes[kind], false);
            if (path) shortCircuit(kind, path);
          }
          return { yes, no: fact(missing, false) };
        }
        const no = fact(join(missing, join(outcomes.falsy, outcomes.null)), false);
        const selected = inverted ? { yes: no, no: yes } : { yes, no };
        if (shortCircuit && selected.no) {
          shortCircuit("falsy", selected.no);
          return { yes: selected.yes, no: undefined };
        }
        return selected;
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
        let pending = eachSource(value, field, guards, (source, selected) => {
          const result = source.property
            ? checkWrite(source.value, selected)
            : visit(source.value, selected);
          missing = join(missing, result);
        });
        if (pending && typeof part === "function" && objectParameter(value)) {
          // A destructured optional object carries the same presence fact as its source.
          const present = assume(pending, value, true);
          if (present) part("truthy", present);
          pending = assume(pending, value, false);
        } else if (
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
        // A predicate returns a Boolean only on paths where the call runs.
        typeof part === "function" &&
        (value.type === "BinaryExpression" ||
          (value.type === "UnaryExpression" && value.operator === "!") ||
          booleanOperand(value, guards) ||
          (value.type === "CallExpression" && onlyHelper(value.callee, guards, "predicate")))
      ) {
        const receiver = optionalReceiver(value);
        // An && probe revisits the call on its false path to distinguish false from undefined.
        const known = receiver && guards.get(expressionKey(value));
        const { yes, no } =
          known === undefined
            ? branches(value, undefined)
            : { yes: known ? guards : undefined, no: known ? undefined : guards };
        if (yes) part("truthy", yes);
        const falsy = receiver && no ? assume(no, receiver, true) : no;
        if (falsy) part("falsy", falsy);
        remaining = receiver ? assume(guards, receiver, false) : undefined;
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
        const { yes, no } =
          typeof part === "function"
            ? branches(test, conditional ? undefined : part)
            : { yes: assume(guards, test, true), no: assume(guards, test, false) };
        const onTrue = yes && visit(conditional ? value.consequent : value.right, yes);
        remaining = join(onTrue, conditional && no ? visit(value.alternate, no) : no);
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
