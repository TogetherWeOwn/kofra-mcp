import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Miniflare } from 'miniflare';
import { unstable_readConfig } from 'wrangler';

const TOKEN = 'mock-kofra-delete-token';
const AUTHORIZATION = `Bearer ${TOKEN}`;
const BUCKET = 'backups';
const KEY_ID = 'KF00000000000000';
const STDIO_ENTRYPOINT = fileURLToPath(new URL('../dist/kofra-mcp.mjs', import.meta.url));

const TOOLS = [
	{
		name: 'bucket_delete',
		path: `https://api.kofra.app/v1/buckets/${BUCKET}`,
		args: (confirm, idempotency_key) => ({ bucket: BUCKET, confirm, idempotency_key }),
		confirmed: { deleted: true, bucket: BUCKET },
		confirmToken: '"deleted":true'
	},
	{
		name: 'key_revoke',
		path: `https://api.kofra.app/v1/keys/${KEY_ID}`,
		args: (confirm, idempotency_key) => ({ key_id: KEY_ID, confirm, idempotency_key }),
		confirmed: { revoked: true, key_id: KEY_ID },
		confirmToken: '"revoked":true'
	}
];

const OUTCOMES = [
	{
		id: 'empty-204',
		status: 204,
		body: null,
		headers: {},
		confirms: true
	},
	{
		id: 'empty-200',
		status: 200,
		body: null,
		headers: {},
		confirms: false
	},
	{
		id: 'empty-201',
		status: 201,
		body: null,
		headers: {},
		confirms: false
	},
	{
		id: 'empty-202',
		status: 202,
		body: null,
		headers: {},
		confirms: false
	},
	{
		id: 'json-200',
		status: 200,
		body: JSON.stringify({ deleted: true, revoked: true }),
		headers: { 'content-type': 'application/json' },
		confirms: false
	},
	{
		id: 'json-202',
		status: 202,
		body: JSON.stringify({ accepted: true }),
		headers: { 'content-type': 'application/json' },
		confirms: false
	},
	{
		id: 'retryable-429',
		status: 429,
		body: JSON.stringify({ status: 429, code: 'rate_limited', retryable: true, detail: TOKEN }),
		headers: { 'content-type': 'application/json', 'retry-after': '1' },
		confirms: false
	},
	{
		id: 'retryable-503',
		status: 503,
		body: JSON.stringify({
			status: 503,
			code: 'service_unavailable',
			retryable: true,
			detail: TOKEN
		}),
		headers: { 'content-type': 'application/json', 'retry-after': '1' },
		confirms: false
	},
	{
		id: 'retryable-409',
		status: 409,
		body: JSON.stringify({
			status: 409,
			code: 'idempotency_key_in_use',
			retryable: true,
			detail: TOKEN
		}),
		headers: { 'content-type': 'application/json', 'retry-after': '1' },
		confirms: false
	},
	{
		id: 'network-error',
		networkError: true,
		confirms: false
	}
];

const OUTCOMES_BY_ID = Object.fromEntries(OUTCOMES.map((outcome) => [outcome.id, outcome]));

function buildMockResponse(outcome) {
	if (!outcome) return new Response(null, { status: 500 });
	if (outcome.networkError) {
		return new Response(null, { status: 502, headers: { 'X-Mock-Network-Error': '1' } });
	}
	return new Response(outcome.body, { status: outcome.status, headers: outcome.headers });
}

function assertToolResult(result, tool, outcome) {
	assert.equal(result.content.length, 1);
	const [part] = result.content;
	assert.equal(part.type, 'text');
	assert.ok(!part.text.includes(TOKEN), 'response leaked bearer token');
	if (outcome.confirms) {
		assert.equal(result.isError, undefined, `${tool.name} ${outcome.id} should confirm on 204`);
		assert.deepEqual(JSON.parse(part.text), tool.confirmed);
	} else {
		assert.equal(result.isError, true, `${tool.name} ${outcome.id} must fail without 204`);
		assert.equal(result.structuredContent, undefined);
		assert.ok(
			!part.text.includes(tool.confirmToken),
			`${tool.name} ${outcome.id} must never confirm`
		);
	}
}

async function runDeleteMatrix(client, readRequests, prefix) {
	const cases = TOOLS.flatMap((tool) => [
		{ tool, decline: true, key: `${prefix}:${tool.name}:declined` },
		...OUTCOMES.map((outcome) => ({
			tool,
			decline: false,
			outcome,
			key: `${prefix}:${tool.name}:${outcome.id}`
		}))
	]);

	await cases.reduce(async (previous, entry) => {
		await previous;
		const before = readRequests().length;
		if (entry.decline) {
			const declined = await client.callTool({
				name: entry.tool.name,
				arguments: entry.tool.args(false, entry.key)
			});
			assert.equal(declined.isError, true);
			assert.equal(declined.structuredContent, undefined);
			assert.equal(readRequests().length, before, `${entry.key} must make no upstream request`);
			return;
		}
		const result = await client.callTool({
			name: entry.tool.name,
			arguments: entry.tool.args(true, entry.key)
		});
		const sent = readRequests().slice(before);
		assert.equal(sent.length, 1, `${entry.key} must send exactly one request without retries`);
		assert.deepEqual(sent[0], {
			method: 'DELETE',
			url: entry.tool.path,
			authorization: AUTHORIZATION,
			idempotencyKey: entry.key
		});
		assertToolResult(result, entry.tool, entry.outcome);
	}, Promise.resolve());
}

function createStdioFetchMock(logPath) {
	return `
		import { appendFileSync } from 'node:fs';
		const logPath = ${JSON.stringify(logPath)};
		const outcomes = ${JSON.stringify(OUTCOMES_BY_ID)};
		globalThis.fetch = async (input, init) => {
			const request = new Request(input, init);
			const key = request.headers.get('idempotency-key') ?? '';
			appendFileSync(
				logPath,
				JSON.stringify({
					method: request.method,
					url: request.url,
					authorization: request.headers.get('authorization'),
					idempotencyKey: key,
					cache: init?.cache ?? null,
					redirect: init?.redirect ?? request.redirect
				}) + '\\n'
			);
			const outcomeId = key.split(':').at(-1) ?? '';
			const outcome = Object.hasOwn(outcomes, outcomeId) ? outcomes[outcomeId] : undefined;
			if (!outcome) return new Response(null, { status: 500 });
			if (outcome.networkError) throw new TypeError('mock upstream disconnect');
			return new Response(outcome.body, { status: outcome.status, headers: outcome.headers });
		};
	`;
}

function readJsonLines(path) {
	let raw = '';
	try {
		raw = readFileSync(path, 'utf8');
	} catch {
		return [];
	}
	return raw
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

async function startLocalWorker(requests, parentFetches) {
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
						return { ...code, globalOutbound: env.MOCK_UPSTREAM };
					}) }
				}, ctx);
			}
		};`;
	const mock = async (request) => {
		const key = request.headers.get('Idempotency-Key') ?? '';
		requests.push({
			method: request.method,
			url: request.url,
			authorization: request.headers.get('Authorization'),
			idempotencyKey: key
		});
		const outcomeId = key.split(':').at(-1) ?? '';
		return buildMockResponse(
			Object.hasOwn(OUTCOMES_BY_ID, outcomeId) ? OUTCOMES_BY_ID[outcomeId] : undefined
		);
	};
	const upstreamWorker = `
		export default {
			async fetch(request, env) {
				const response = await env.MOCK_API.fetch(request);
				if (response.headers.get('X-Mock-Network-Error') === '1') {
					await response.body?.cancel();
					throw new Error('mock upstream disconnect');
				}
				return response;
			}
		};`;
	return new Miniflare({
		workers: [
			{
				config: {
					name: 'kofra-mcp-delete-confirm-test',
					compatibilityDate: compatibility_date,
					compatibilityFlags: compatibility_flags,
					env: {
						CF_VERSION_METADATA: { type: 'version-metadata' },
						PRIVATE_API: { type: 'worker-loader' },
						MOCK_UPSTREAM: { type: 'worker', worker: 'kofra-mcp-mock-upstream' }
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
			},
			{
				config: {
					name: 'kofra-mcp-mock-upstream',
					compatibilityDate: compatibility_date,
					env: {
						MOCK_API: { type: 'fetcher', handler: mock }
					},
					manifest: {
						mainModule: 'upstream.js',
						modules: {
							'upstream.js': { type: 'esm', contents: upstreamWorker }
						}
					}
				}
			}
		]
	});
}

describe('delete confirmation across real transports', () => {
	it('confirms bucket_delete and key_revoke only on HTTP 204 over stdio without retries', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'kofra-mcp-stdio-delete-'));
		const logPath = join(dir, 'requests.jsonl');
		const mockApi = createStdioFetchMock(logPath);
		const client = new Client({ name: 'kofra-mcp-stdio-delete-test', version: '0.0.0' });
		try {
			await client.connect(
				new StdioClientTransport({
					command: process.execPath,
					args: [
						'--import',
						`data:text/javascript,${encodeURIComponent(mockApi)}`,
						STDIO_ENTRYPOINT
					],
					env: { KOFRA_API_TOKEN: TOKEN }
				})
			);
			await runDeleteMatrix(
				client,
				() =>
					readJsonLines(logPath).map(({ method, url, authorization, idempotencyKey }) => ({
						method,
						url,
						authorization,
						idempotencyKey
					})),
				'stdio'
			);
			const recorded = readJsonLines(logPath);
			assert.equal(recorded.length, TOOLS.length * OUTCOMES.length);
			for (const entry of recorded) {
				assert.equal(entry.cache, 'no-store');
				assert.equal(entry.redirect, 'manual');
			}
		} finally {
			try {
				await client.close();
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}
	});

	for (const era of ['modern', 'legacy']) {
		it(`confirms bucket_delete and key_revoke only on HTTP 204 over local Worker (${era} era) without retries`, async () => {
			const requests = [];
			const parentFetches = [];
			const runtime = await startLocalWorker(requests, parentFetches);
			const client = new Client(
				{ name: `kofra-mcp-worker-delete-${era}`, version: '0.0.0' },
				era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}
			);
			try {
				await client.connect(
					new StreamableHTTPClientTransport(new URL('/mcp', await runtime.ready), {
						requestInit: { headers: { Authorization: AUTHORIZATION } }
					})
				);
				assert.equal(client.getProtocolEra(), era);
				await runDeleteMatrix(client, () => requests, `worker-${era}`);
				assert.equal(requests.length, TOOLS.length * OUTCOMES.length);
				assert.deepEqual(parentFetches, []);
			} finally {
				try {
					await client.close();
				} finally {
					await runtime.dispose();
				}
			}
		});
	}
});
