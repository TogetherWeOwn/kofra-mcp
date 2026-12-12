# Kofra MCP docs

## Using Kofra MCP

- [User guide](./user/README.md)
- [Install](./user/install.md)
- [FAQ](./user/faq.md)

---

## Working on Kofra MCP

Start with the [development runbook](./operations/00_development.md),
[contribution policy](../CONTRIBUTING.md), and [trademark policy](../TRADEMARK.md).

### Internals (in reading order)

- [00 · Glossary](./internals/00_glossary.md)
- [01 · Architecture](./internals/01_architecture.md)
- [15 · Testing](./internals/15_testing.md)

### Runbooks

- [00 · Development and local builds](./operations/00_development.md)
- [03 · Release](./operations/03_release.md)
- [04 · Worker deploys](./operations/04_worker_deploys.md)

### Writing docs

People who connect an MCP client are users. People changing this repo are developers.

- In `docs/internals/`, explain decisions, cross-component constraints and traps a maintainer would miss by reading the code. Give each new page a lasting purpose. Keep the glossary to shared terms.
- Rewrite or remove outdated guidance. Leave implementation details to the source and change histories to PRs.
- In `docs/user/`, help users start a task and explain anything surprising in the product's voice. Leave out contributor tooling and UI walkthroughs.
- Keep maintainer setup, release and debugging procedures in `docs/operations/`.
