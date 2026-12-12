#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { unstable_dev } from "wrangler";

const worker = await unstable_dev("src/index.ts", {
  local: true,
  logLevel: "error",
  experimental: { disableDevRegistry: true, watch: false },
});
const base = `http://127.0.0.1:${worker.port}`;
try {
  const page = await fetch(`${base}/docs/codex-quickstart.md`, { redirect: "error" });
  const markdown = await page.text();
  console.log("GET", page.url, page.status, markdown.split("\n")[0], sha256(markdown));
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("x-robots-tag"), "noindex");
  assert.match(markdown, /^# Kofra quickstart for Codex CLI\n/);

  await verify("/docs", markdown);
  await verify("/mcp", markdown);
  await verify("stdio", markdown);
} finally {
  await worker.stop();
}

async function verify(entry, markdown) {
  const client = new Client({ name: "verify-kofra-mcp", version: "1" });
  try {
    const transport =
      entry === "stdio"
        ? new StdioClientTransport({ command: process.execPath, args: ["dist/kofra-mcp.mjs"] })
        : new StreamableHTTPClientTransport(new URL(entry, base));
    await client.connect(transport);
    const server = client.getServerVersion();
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    console.log(entry, server.name, server.version, client.getProtocolEra(), "tools/list", names);
    assert.equal(server.name, "kofra-docs");
    assert.deepEqual(names, ["docs_search", "docs_read"]);
    if (process.argv[2] === "doctor") return;

    const query = { query: "connect codex to kofra", limit: 1 };
    const search = await client.callTool({ name: "docs_search", arguments: query });
    const hit = search.structuredContent?.results?.[0];
    console.log(entry, "docs_search", query, hit?.uri);
    assert.notEqual(search.isError, true);
    assert.equal(hit?.uri, "kofra://docs/codex-quickstart");

    const read = await client.callTool({ name: "docs_read", arguments: { slug: hit.uri } });
    assert.notEqual(read.isError, true);
    const doc = read.structuredContent;
    assert.equal(doc.mimeType, "text/markdown");
    assert.equal(doc.uri, hit.uri);
    assert.equal(doc.truncated, false);
    assert.ok(doc.text === markdown, `${entry} docs_read structuredContent differs from GET`);
    const parts = read.content.map((part) => {
      assert.equal(part.type, "text");
      return part.text;
    });
    assert.ok(parts.join("") === markdown, `${entry} docs_read text differs from GET`);
    console.log(entry, "docs_read", hit.uri, doc.mimeType, sha256(doc.text));
  } finally {
    await client.close();
  }
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}
