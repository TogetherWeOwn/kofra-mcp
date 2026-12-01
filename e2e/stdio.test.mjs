import assert from 'node:assert/strict';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const entrypoint = fileURLToPath(new URL('../dist/kofra-mcp.mjs', import.meta.url));

for (const token of ['', 'mock-kofra-api-token']) {
	it(`serves stdio tools ${token ? 'with' : 'without'} a local token`, async () => {
		const client = new Client({ name: 'kofra-mcp-stdio-test', version: '0.0.0' });
		const transport = new StdioClientTransport({
			command: process.execPath,
			args: [entrypoint],
			env: { KOFRA_API_TOKEN: token }
		});
		await client.connect(transport);
		try {
			const { tools } = await client.listTools();
			assert.ok(tools.some(({ name }) => name === 'docs_search'));
			assert.equal(
				tools.some(({ name }) => name === 'whoami'),
				Boolean(token)
			);
		} finally {
			await client.close();
		}
	});
}
