import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

const TEST_EXCLUDE = [
  "**/.t3/**",
  "**/node_modules/**",
  "**/dist/**",
  "**/.{idea,git,cache,output,temp}/**",
];

export default defineConfig({
  run: {
    cache: { scripts: false },
  },
  test: {
    environment: "node",
    env: { VP_REMOTE_CACHE: "off", VP_REMOTE_CACHE_URL: "" },
    exclude: TEST_EXCLUDE,
    hookTimeout: 60_000,
    testTimeout: 60_000,
    allowOnly: !process.env.CI,
    retry: 0,
    fakeTimers: {
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "setImmediate",
        "clearImmediate",
        "Date",
        "performance",
        "requestAnimationFrame",
        "cancelAnimationFrame",
        "requestIdleCallback",
        "cancelIdleCallback",
      ],
    },
  },
  staged: {
    "*": ["vp fmt --no-error-on-unmatched-pattern", "vp lint --no-error-on-unmatched-pattern"],
  },
  fmt: {
    ignorePatterns: [
      "dist",
      "node_modules",
      "pnpm-lock.yaml",
      "*.tsbuildinfo",
      "LICENSE",
      "content/**",
      "generated/**",
      "discovery/**",
      "tools/f7/**",
    ],
    sortPackageJson: {},
    overrides: [
      {
        files: [
          "src/**",
          "test/**",
          "e2e/**",
          "tools/**",
          "vitest.config.ts",
          "tsconfig.json",
          "wrangler.jsonc",
        ],
        options: {
          useTabs: true,
          singleQuote: true,
          trailingComma: "none",
          printWidth: 100,
        },
      },
      {
        files: [".devcontainer/devcontainer.json"],
        options: {
          trailingComma: "none",
        },
      },
    ],
  },
  lint: {
    ignorePatterns: [
      "dist",
      "node_modules",
      "pnpm-lock.yaml",
      "*.tsbuildinfo",
      "content/**",
      "generated/**",
      "discovery/**",
      "tools/f7/**",
    ],
    plugins: ["eslint", "oxc", "unicorn", "typescript"],
    jsPlugins: ["./oxlint-plugin-kofra/index.ts"],
    categories: {
      correctness: "error",
      suspicious: "warn",
      perf: "warn",
    },
    rules: {
      "oxc/no-accumulating-spread": "error",
      "typescript/no-explicit-any": "error",
      "eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      "kofra/no-low-value-comments": "error",
      "kofra/no-polling-loop-in-tests": "error",
      "kofra/no-real-time-wait-in-tests": "error",
      "kofra/no-test-in-loop": "error",
      "kofra/no-test-timeout-or-unreasoned-skip": "error",
      "kofra/no-wall-clock-in-tests": "error",
      "kofra/require-suppression-reason": "error",
    },
    overrides: [
      {
        files: ["src/**"],
        rules: {
          "kofra/require-cached-tool-schema": "error",
          "eslint/no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: ["**/content/sdk", "**/content/sdk/**"],
                  message:
                    "Import createKofraApi, count, KofraError, and CallOptions from ./kofra-api so every Kofra API response uses exact int64 parsing.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["src/kofra-api.ts"],
        rules: { "eslint/no-restricted-imports": "off" },
      },
      {
        files: ["e2e/**"],
        rules: {
          "kofra/no-polling-loop-in-tests": "off",
          "kofra/no-real-time-wait-in-tests": "off",
          "kofra/no-wall-clock-in-tests": "off",
        },
      },
    ],
    options: {
      reportUnusedDisableDirectives: "error",
      typeAware: false,
      typeCheck: false,
    },
  },
});
