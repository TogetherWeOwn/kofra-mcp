import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { it } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Miniflare } from 'miniflare';
import { unstable_readConfig } from 'wrangler';

it('calls the mock Kofra API from workerd and refuses upstream redirects', async () => {
	const authorization = 'Bearer mock-kofra-api-token';
	const writeAuthorization = 'Bearer mock-kofra-write-token';
	const bucket = {
		name: 'codex-test',
		created_at: '2026-11-19T10:00:00Z',
		stored_bytes: 0,
		object_count: 0
	};
	// Raw JSON, because JavaScript numbers cannot hold these counters.
	const largeBucket = JSON.stringify({ ...bucket, name: 'large-bucket' })
		.replace('"stored_bytes":0', '"stored_bytes":9007199254740993')
		.replace('"object_count":0', '"object_count":9223372036854775807');
	const identity = {
		id: 'tok_01jd3p5d9v1n6z8r0t2v4x6y8a',
		workspace_id: 'ws_test',
		scopes: ['buckets:read'],
		buckets: [bucket.name],
		allowed_ips: null,
		agent: true,
		expires_at: '2027-02-17T10:00:00Z'
	};
	const fetched = [];
	const writes = [];
	const parentFetches = [];
	const { compatibility_date, compatibility_flags } = unstable_readConfig({});
	const dist = new URL('../dist/', import.meta.url);
	const script = await readFile(new URL('index.js', dist), 'utf8');
	const contentModule = script.match(/from "\.\/([a-f0-9]+-content\.json)"/)?.[1];
	assert.ok(contentModule, 'Wrangler bundle is missing the documentation text module');
	const entry = `
		import app from './app.js';
		export { RequestLog } from './app.js';
		export default {
			fetch(request, env, ctx) {
				return app.fetch(request, {
					...env,
					PRIVATE_API: { get: (name, load) => env.PRIVATE_API.get(name, async () => {
						const code = await load();
						if (code.compatibilityDate !== ${JSON.stringify(compatibility_date)}) {
							throw new Error('Review the Dynamic Worker compatibility date after updating Wrangler config');
						}
						return { ...code, globalOutbound: env.MOCK_API };
					}) }
				}, ctx);
			}
		};`;
	const mock = async (request) => {
		const token = request.headers.get('Authorization');
		fetched.push([request.url, token]);
		if (request.url === 'https://api.kofra.app/v1/tokens/verify') return Response.json(identity);
		if (request.url === `https://api.kofra.app/v1/buckets/${bucket.name}`)
			return Response.json(bucket);
		if (request.url === 'https://api.kofra.app/v1/buckets/large-bucket')
			return new Response(largeBucket);
		if (request.url === 'https://api.kofra.app/v1/buckets') {
			if (request.method === 'POST') {
				if (token !== writeAuthorization)
					return Response.json({ code: 'insufficient_scope' }, { status: 403 });
				writes.push([request.headers.get('Idempotency-Key'), await request.json()]);
				return Response.json(bucket, { status: 201 });
			}
			return Response.json({ data: [bucket], next_cursor: null });
		}
		return new Response(null, {
			status: 302,
			headers: { Location: 'https://example.com/redirected' }
		});
	};
	const runtime = new Miniflare({
		workers: [
			{
				config: {
					name: 'kofra-mcp-test',
					compatibilityDate: compatibility_date,
					compatibilityFlags: compatibility_flags,
					env: {
						CF_VERSION_METADATA: { type: 'version-metadata' },
						PRIVATE_API: { type: 'worker-loader' },
						MOCK_API: { type: 'fetcher', handler: mock }
					},
					exports: { RequestLog: { type: 'worker' } },
					manifest: {
						mainModule: 'index.js',
						modules: {
							'index.js': { type: 'esm', contents: entry },
							'app.js': { type: 'esm', contents: script },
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
							parentFetches.push(request.url);
							return new Response(null, { status: 502 });
						}
					}
				}
			}
		]
	});
	const client = new Client({ name: 'kofra-mcp-workerd-test', version: '0.0.0' });
	const writer = new Client({ name: 'kofra-mcp-workerd-writer', version: '0.0.0' });
	const connect = async (client, token) =>
		client.connect(
			new StreamableHTTPClientTransport(new URL('/mcp', await runtime.ready), {
				requestInit: { headers: { Authorization: token } }
			})
		);
	try {
		await connect(client, authorization);
		const whoami = await client.callTool({ name: 'whoami', arguments: {} });
		assert.equal(whoami.isError, undefined);
		assert.deepEqual(JSON.parse(whoami.content[0].text), identity);
		const get = await client.callTool({ name: 'bucket_get', arguments: { bucket: bucket.name } });
		assert.equal(get.isError, undefined);
		assert.deepEqual(JSON.parse(get.content[0].text), bucket);
		const large = await client.callTool({
			name: 'bucket_get',
			arguments: { bucket: 'large-bucket' }
		});
		assert.equal(large.content[0].text, largeBucket);
		const list = await client.callTool({ name: 'buckets_list', arguments: {} });
		assert.equal(list.isError, undefined);
		assert.deepEqual(JSON.parse(list.content[0].text), { data: [bucket], next_cursor: null });
		const createCall = {
			name: 'bucket_create',
			arguments: { name: bucket.name, idempotency_key: 'workerd-fixture' }
		};
		const refused = await client.callTool(createCall);
		assert.equal(refused.isError, true);
		assert.match(refused.content[0].text, /^insufficient_scope:/);
		await connect(writer, writeAuthorization);
		const create = await writer.callTool(createCall);
		assert.equal(create.isError, undefined);
		assert.deepEqual(JSON.parse(create.content[0].text), bucket);
		assert.deepEqual(writes, [['workerd-fixture', { name: bucket.name }]]);
		const redirect = await client.callTool({
			name: 'bucket_get',
			arguments: { bucket: 'backups' }
		});
		assert.equal(redirect.isError, true);
		assert.deepEqual(parentFetches, []);
		assert.deepEqual(fetched, [
			['https://api.kofra.app/v1/tokens/verify', authorization],
			[`https://api.kofra.app/v1/buckets/${bucket.name}`, authorization],
			['https://api.kofra.app/v1/buckets/large-bucket', authorization],
			['https://api.kofra.app/v1/buckets', authorization],
			['https://api.kofra.app/v1/buckets', authorization],
			['https://api.kofra.app/v1/buckets', writeAuthorization],
			['https://api.kofra.app/v1/buckets/backups', authorization]
		]);
	} finally {
		await writer.close();
		await client.close();
		await runtime.dispose();
	}
});
