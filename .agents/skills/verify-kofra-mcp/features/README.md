# Kofra MCP verification map

Run [Launch and Doctor](../SKILL.md#launch) before choosing a workflow. Each command starts new
instances. Never point a client at an existing session or follow a public link out of a guide.

| Workflow                            | Command               | Evidence                                                |
| ----------------------------------- | --------------------- | ------------------------------------------------------- |
| [Find the Codex guide](guide.md)    | `"$verify" guide`     | Search result and matching Markdown over HTTP and stdio |
| [Discover the Worker](discovery.md) | `"$verify" endpoints` | Local links, indexing policy and browser access         |
| [Check available tools](tools.md)   | `"$verify" endpoints` | Anonymous and fixture tool lists in the MCP client      |

Use one endpoint log for both rows. Record the feature ID and each entry point with its result.
For a missing prerequisite, report the attempted command and what failed. A skipped path has no proof.
