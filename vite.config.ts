import "vite-plus/test/config";
import { defineConfig } from "vite-plus";
import { cachedTestTasks } from "./scripts/lib/cached-tests.ts";
import { cliTestFiles } from "./scripts/lib/cli-test-files.ts";

const TEST_EXCLUDE = [
  "**/.repos/**",
  "**/.t3/**",
  "**/node_modules/**",
  "**/dist/**",
  "**/.{idea,git,cache,output,temp}/**",
];

const TEST_CONFIG_PACKAGES: string[] = [];
const isRepoRootTestRun = process.cwd() === import.meta.dirname;

const ownedTestProjects = await (async () => {
  const files = isRepoRootTestRun ? await cliTestFiles() : undefined;
  if (!files) return undefined;
  const owner = (file: string) => {
    return TEST_CONFIG_PACKAGES.find((dir) => file.startsWith(`${dir}/`)) ?? "root";
  };
  return new Set(files.map(owner));
})();
const includesTestProject = (project: string) => ownedTestProjects?.has(project) ?? true;

const taskCacheConfig = { scripts: false };

export default defineConfig({
  run: {
    cache: taskCacheConfig,
    tasks: {
      ...cachedTestTasks(process.env.KOFRA_MCP_CACHED_TESTS),
    },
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
    ...(isRepoRootTestRun
      ? {
          projects: [
            ...TEST_CONFIG_PACKAGES.filter(includesTestProject),
            ...(includesTestProject("root")
              ? [
                  {
                    extends: true,
                    test: {
                      name: "root",
                      exclude: [...TEST_EXCLUDE, ...TEST_CONFIG_PACKAGES.map((dir) => `${dir}/**`)],
                    },
                  },
                ]
              : []),
          ],
        }
      : {}),
  },
  staged: {
    "*": ["vp fmt --no-error-on-unmatched-pattern", "vp lint --no-error-on-unmatched-pattern"],
  },
  fmt: {
    ignorePatterns: [
      ".repos/**",
      "dist",
      "dist-electron",
      "node_modules",
      "pnpm-lock.yaml",
      "*.tsbuildinfo",
      "LICENSE",
      "content/**",
      "generated/**",
      "discovery/**",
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
      ".repos",
      ".repos/**",
      "dist",
      "dist-electron",
      "node_modules",
      "pnpm-lock.yaml",
      "*.tsbuildinfo",
      "content/**",
      "generated/**",
      "discovery/**",
    ],
    plugins: ["eslint", "oxc", "unicorn", "typescript"],
    jsPlugins: ["./oxlint-plugin-kofra/index.ts"],
    categories: {
      correctness: "warn",
      suspicious: "warn",
      perf: "warn",
    },
    rules: {
      "oxc/no-accumulating-spread": "error",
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
        files: ["src/**", "test/**", "e2e/**", "tools/**"],
        rules: {
          "kofra/no-low-value-comments": "warn",
          "kofra/no-polling-loop-in-tests": "warn",
          "kofra/no-real-time-wait-in-tests": "warn",
          "kofra/no-test-in-loop": "warn",
          "kofra/no-wall-clock-in-tests": "warn",
          "kofra/require-suppression-reason": "warn",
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
