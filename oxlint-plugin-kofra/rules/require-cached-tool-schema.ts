import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

const TOOL_SCHEMA_SPECIFIER = /(?:^|\/)tool-schema(?:\.[cm]?[jt]s)?$/u;
const TOOL_SCHEMA_FILE = /(?:^|[/\\])src[/\\]tool-schema\.ts$/u;

const NON_MODULE_ANCESTORS = new Set<ESTree.Node["type"]>([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "PropertyDefinition",
  "AccessorProperty",
]);

const MSG_USE_WRAPPER =
  "Use registerTool(server, ...) from ./tool-schema so TypeScript enforces module-scope cacheToolSchema(...) schemas.";
const MSG_MODULE_SCOPE =
  "Call cacheToolSchema(...) at module scope so requests reuse the cached schema.";
const MSG_DIRECT_CALL =
  "Call cacheToolSchema(...) directly at module scope instead of aliasing, passing, or re-exporting it.";

function staticString(node: ESTree.Node | null | undefined): string | undefined {
  if (!node) return;
  const expr = Option.getOrUndefined(unwrapExpression(node));
  if (!expr) return;
  if (expr.type === "Literal" && typeof expr.value === "string") return expr.value;
  if (
    expr.type === "TemplateLiteral" &&
    expr.expressions.length === 0 &&
    expr.quasis.length === 1
  ) {
    return expr.quasis[0]?.value.cooked ?? expr.quasis[0]?.value.raw;
  }
}

function staticKeyName(node: ESTree.Node, computed: boolean): string | undefined {
  if (computed) return staticString(node);
  return Option.getOrUndefined(getPropertyName(node));
}

function isToolSchemaSource(source: ESTree.Node | null | undefined): boolean {
  const value = staticString(source);
  return value !== undefined && TOOL_SCHEMA_SPECIFIER.test(value);
}

function outerExpression(node: ESTree.Node): ESTree.Node {
  let current = node;
  while (current.parent) {
    const parent = current.parent;
    if (
      (parent.type === "ParenthesizedExpression" ||
        parent.type === "ChainExpression" ||
        parent.type === "TSAsExpression" ||
        parent.type === "TSSatisfiesExpression" ||
        parent.type === "TSNonNullExpression" ||
        parent.type === "TSTypeAssertion" ||
        parent.type === "TSInstantiationExpression") &&
      parent.expression === current
    ) {
      current = parent;
      continue;
    }
    break;
  }
  return current;
}

function isTypePosition(node: ESTree.Node): boolean {
  let current: ESTree.Node | null = node;
  while (current.parent?.type === "TSQualifiedName") current = current.parent;
  const parent = current.parent;
  return parent?.type === "TSTypeQuery" || parent?.type === "TSTypeReference";
}

function isNonCacheNamespaceDestructuring(expr: ESTree.Node): boolean {
  const parent = expr.parent;
  if (
    parent?.type !== "VariableDeclarator" ||
    parent.init !== expr ||
    parent.id.type !== "ObjectPattern"
  ) {
    return false;
  }
  return parent.id.properties.every((prop) => {
    if (prop.type !== "Property") return false;
    const key = staticKeyName(prop.key, prop.computed);
    return key !== undefined && key !== "cacheToolSchema";
  });
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Register MCP tools through ./tool-schema and call cacheToolSchema(...) directly at module scope.",
    },
  },
  create(context) {
    if (TOOL_SCHEMA_FILE.test(context.filename)) return {};

    const { sourceCode } = context;
    type Variable = ReturnType<typeof sourceCode.getDeclaredVariables>[number];
    const cacheVariables = new Set<Variable>();
    const namespaceVariables = new Set<Variable>();
    const reported = new Set<ESTree.Node>();
    const deferredMemberChecks: Array<ESTree.MemberExpression> = [];
    const deferredPatternChecks: Array<ESTree.ObjectPattern> = [];
    const deferredLocalExports: Array<ESTree.ExportSpecifier> = [];

    const reportOnce = (node: ESTree.Node, message: string) => {
      if (reported.has(node)) return;
      reported.add(node);
      context.report({ node, message });
    };

    const bindingOf = (node: ESTree.Node): Variable | null | undefined => {
      const { references } = sourceCode.getScope(node);
      return references.find((ref) => ref.identifier === node)?.resolved;
    };

    const isNamespaceExpr = (node: ESTree.Node | null | undefined): boolean => {
      const expr = Option.getOrUndefined(unwrapExpression(node));
      if (expr?.type !== "Identifier") return false;
      const binding = bindingOf(expr);
      return binding !== null && binding !== undefined && namespaceVariables.has(binding);
    };

    const isModuleScope = (node: ESTree.Node): boolean => {
      if (sourceCode.getScope(node).variableScope.block.type !== "Program") return false;
      let current = node.parent;
      while (current) {
        if (NON_MODULE_ANCESTORS.has(current.type)) return false;
        current = current.parent;
      }
      return true;
    };

    const checkDirectCall = (calleeNode: ESTree.Node, reportNode: ESTree.Node) => {
      const expr = outerExpression(calleeNode);
      const parent = expr.parent;
      if (parent?.type === "CallExpression" && parent.callee === expr) {
        if (!isModuleScope(parent)) reportOnce(parent, MSG_MODULE_SCOPE);
        return;
      }
      reportOnce(reportNode, MSG_DIRECT_CALL);
    };

    return {
      ImportDeclaration(node) {
        if (node.importKind === "type" || !isToolSchemaSource(node.source)) return;
        const declared = sourceCode.getDeclaredVariables(node);
        for (const specifier of node.specifiers) {
          const variable = declared.find((v) => v.defs.some((d) => d.node === specifier));
          if (!variable) continue;
          if (specifier.type === "ImportNamespaceSpecifier") {
            namespaceVariables.add(variable);
          } else if (
            specifier.type === "ImportSpecifier" &&
            specifier.importKind !== "type" &&
            staticKeyName(specifier.imported, false) === "cacheToolSchema"
          ) {
            cacheVariables.add(variable);
          }
        }
      },

      ExportAllDeclaration(node) {
        if (node.exportKind !== "type" && isToolSchemaSource(node.source)) {
          reportOnce(node, MSG_DIRECT_CALL);
        }
      },

      ExportNamedDeclaration(node) {
        if (node.exportKind === "type") return;
        if (node.source) {
          if (!isToolSchemaSource(node.source)) return;
          for (const specifier of node.specifiers) {
            if (
              specifier.exportKind !== "type" &&
              staticKeyName(specifier.local, false) === "cacheToolSchema"
            ) {
              reportOnce(specifier, MSG_DIRECT_CALL);
            }
          }
          return;
        }
        for (const specifier of node.specifiers) {
          if (specifier.exportKind !== "type") deferredLocalExports.push(specifier);
        }
      },

      ImportExpression(node) {
        if (isToolSchemaSource(node.source)) reportOnce(node, MSG_DIRECT_CALL);
      },

      MemberExpression(node) {
        if (staticKeyName(node.property, node.computed) === "registerTool") {
          deferredMemberChecks.push(node);
        }
      },

      ObjectPattern(node) {
        deferredPatternChecks.push(node);
      },

      "Program:exit"() {
        for (const node of deferredMemberChecks) {
          if (!isNamespaceExpr(node.object)) reportOnce(node, MSG_USE_WRAPPER);
        }

        for (const pattern of deferredPatternChecks) {
          const fromNamespace =
            pattern.parent.type === "VariableDeclarator" &&
            pattern.parent.id === pattern &&
            isNamespaceExpr(pattern.parent.init);
          if (fromNamespace) continue;
          for (const prop of pattern.properties) {
            if (
              prop.type === "Property" &&
              staticKeyName(prop.key, prop.computed) === "registerTool"
            ) {
              reportOnce(prop, MSG_USE_WRAPPER);
            }
          }
        }

        for (const specifier of deferredLocalExports) {
          const binding = bindingOf(specifier.local);
          if (binding && (cacheVariables.has(binding) || namespaceVariables.has(binding))) {
            reportOnce(specifier.local, MSG_DIRECT_CALL);
          }
        }

        for (const variable of cacheVariables) {
          for (const ref of variable.references) {
            if (isTypePosition(ref.identifier)) continue;
            checkDirectCall(ref.identifier, ref.identifier);
          }
        }

        for (const variable of namespaceVariables) {
          for (const ref of variable.references) {
            if (isTypePosition(ref.identifier)) continue;
            const expr = outerExpression(ref.identifier);
            const parent = expr.parent;
            if (parent?.type === "MemberExpression" && parent.object === expr) {
              const name = staticKeyName(parent.property, parent.computed);
              if (name === "cacheToolSchema") {
                checkDirectCall(parent, parent);
              } else if (name === undefined) {
                reportOnce(parent, MSG_DIRECT_CALL);
              }
            } else if (!isNonCacheNamespaceDestructuring(expr)) {
              reportOnce(ref.identifier, MSG_DIRECT_CALL);
            }
          }
        }
      },
    };
  },
});
