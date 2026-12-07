---
title: Project Conventions
model: gpt-6-1-sol
reasoning: low
input: incremental
tools:
  - browse_code
  - modify_pr
include:
  - "**/*.{ts,mjs}"
exclude:
  - "**/*.test.*"
  - "content/**"
  - "generated/**"
  - "discovery/**"
requires:
  - Check
maxBudgetPerRun: 5
maxBudgetPerPR: 25
conclusion: neutral
showToolCalls: true
---

# Project conventions review

- The documentation server stays read-only and free of account data.
- Browser origin checks, response sanitisation and the preview indexing policy (`noindex` on every response) are preserved.
- Copied or generated content (`content/` copies, `content/docs/api/`, `generated/`, `discovery/`) changes only through `tools/sync-content.mjs` or `tools/generate.mjs`.
- No credentials, production configuration values, private paths, internal references or personal details.
