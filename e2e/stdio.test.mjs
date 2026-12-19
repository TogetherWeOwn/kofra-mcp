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

it('returns exact int64 counters over stdio', async () => {
	// Raw JSON, because JavaScript numbers cannot hold these counters.
	const bucket =
		'{"name":"backups","created_at":"2026-11-19T10:00:00Z","stored_bytes":9007199254740993,"object_count":9223372036854775807}';
	const mockApi = `globalThis.fetch = async (url) =>
		String(url) === 'https://api.kofra.app/v1/buckets/backups'
			? new Response(${JSON.stringify(bucket)})
			: new Response(null, { status: 500 });`;
	const client = new Client({ name: 'kofra-mcp-stdio-test', version: '0.0.0' });
	await client.connect(
		new StdioClientTransport({
			command: process.execPath,
			args: ['--import', `data:text/javascript,${encodeURIComponent(mockApi)}`, entrypoint],
			env: { KOFRA_API_TOKEN: 'mock-kofra-api-token' }
		})
	);
	try {
		const result = await client.callTool({ name: 'bucket_get', arguments: { bucket: 'backups' } });
		assert.equal(result.content[0].text, bucket);
	} finally {
		await client.close();
	}
});
