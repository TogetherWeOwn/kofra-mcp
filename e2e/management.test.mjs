import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { it } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Miniflare } from 'miniflare';
import { unstable_readConfig } from 'wrangler';

it('calls the mock Kofra API from workerd and refuses upstream redirects', async () => {
	const authorization = 'Bearer mock-kofra-api-token';
	const fetched = [];
	const { compatibility_date, compatibility_flags } = unstable_readConfig({});
	const dist = new URL('../dist/', import.meta.url);
	const script = await readFile(new URL('index.js', dist), 'utf8');
	const contentModule = script.match(/from "\.\/([a-f0-9]+-content\.json)"/)?.[1];
	assert.ok(contentModule, 'Wrangler bundle is missing the documentation text module');
	const runtime = new Miniflare({
		workers: [
			{
				config: {
					name: 'kofra-mcp-test',
					compatibilityDate: compatibility_date,
					compatibilityFlags: compatibility_flags,
					manifest: {
						mainModule: 'index.js',
						modules: {
							'index.js': { type: 'esm', contents: script },
							[contentModule]: {
								type: 'text',
								contents: await readFile(new URL(contentModule, dist), 'utf8')
							}
						}
					}
				},
				dev: {
					outboundService: {
						type: 'fetcher',
						handler: (request) => {
							fetched.push([request.url, request.headers.get('Authorization')]);
							if (request.url === 'https://api.kofra.app/v1/buckets') {
								return Response.json({ data: [], next_cursor: null });
							}
							return new Response(null, {
								status: 302,
								headers: { Location: 'https://example.com/redirected' }
							});
						}
					}
				}
			}
		]
	});
	const client = new Client({ name: 'kofra-mcp-workerd-test', version: '0.0.0' });
	try {
		await client.connect(
			new StreamableHTTPClientTransport(new URL('/mcp', await runtime.ready), {
				requestInit: { headers: { Authorization: authorization } }
			})
		);
		const list = await client.callTool({ name: 'buckets_list', arguments: {} });
		assert.deepEqual(list.content, [{ type: 'text', text: '{"data":[],"next_cursor":null}' }]);
		assert.equal(list.isError, undefined);
		const redirect = await client.callTool({
			name: 'bucket_get',
			arguments: { bucket: 'backups' }
		});
		assert.equal(redirect.isError, true);
		assert.deepEqual(fetched, [
			['https://api.kofra.app/v1/buckets', authorization],
			['https://api.kofra.app/v1/buckets/backups', authorization]
		]);
	} finally {
		await client.close();
		await runtime.dispose();
	}
});
