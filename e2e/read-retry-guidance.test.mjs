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

const TOKEN = 'mock-kofra-read-retry-token';
const AUTHORIZATION = `Bearer ${TOKEN}`;
const REQUEST_ID = 'req_01jd3k9v6q2m8x4t7r5n0b1c2d';
const BUCKET = 'backups';
const KEY_ID = 'KF00000000000000';
const DAY = '2026-11-01';
const STDIO_ENTRYPOINT = fileURLToPath(new URL('../dist/kofra-mcp.mjs', import.meta.url));

const LIMIT_TEXT = 'Kofra is limiting requests. Wait before retrying this read once.';
const BUSY_DELAY_TEXT = 'Kofra is temporarily unavailable. Wait before retrying this read once.';
const BUSY_BRIEF_TEXT =
	'Kofra is temporarily unavailable. Wait briefly, then retry this read once.';
const DO_NOT_REPEAT_TEXT = 'Kofra could not complete this read. Do not repeat the same request.';
const READ_FAILED_TEXT =
	'Kofra API did not complete this read. If the issue persists, contact Kofra support.';

const READ_TOOLS = [
	{ name: 'usage_current', args: {}, url: 'https://api.kofra.app/v1/usage' },
	{
		name: 'usage_get',
		args: { start_date: DAY, end_date: DAY },
		url: 'https://api.kofra.app/v1/usage/days?after=2026-10-31&limit=1'
	},
	{ name: 'buckets_list', args: {}, url: 'https://api.kofra.app/v1/buckets' },
	{
		name: 'bucket_get',
		args: { bucket: BUCKET },
		url: `https://api.kofra.app/v1/buckets/${BUCKET}`
	},
	{ name: 'keys_list', args: {}, url: 'https://api.kofra.app/v1/keys' },
	{ name: 'whoami', args: {}, url: 'https://api.kofra.app/v1/tokens/verify' },
	{
		name: 'key_create',
		args: { grants: [{ bucket: BUCKET, access: 'read' }] },
		url: 'https://api.kofra.app/v1/tokens/verify'
	},
	{ name: 'key_rotate', args: { key_id: KEY_ID }, url: 'https://api.kofra.app/v1/tokens/verify' }
];

const TOOL_BY_NAME = Object.fromEntries(READ_TOOLS.map((tool) => [tool.name, tool]));

function problemReply(status, retryable, options = {}) {
	const { code = 'temporary_queue_limit', delay, requestId } = options;
	const json = { status, code, retryable, detail: `Bearer ${TOKEN}` };
	if (requestId) json.request_id = requestId;
	const headers = delay !== undefined ? { 'Retry-After': delay } : {};
	return { status, json, headers };
}

const USAGE_CURRENT_CASES = [
	{
		id: 'unfamiliar-429-retryable-delay',
		reply: problemReply(429, true, { delay: '89', requestId: REQUEST_ID }),
		expectedText: `${LIMIT_TEXT} Retry-After is 89 seconds. Kofra request ID: ${REQUEST_ID}.`
	},
	{
		id: 'unfamiliar-503-retryable-delay',
		reply: problemReply(503, true, { delay: '97', requestId: REQUEST_ID }),
		expectedText: `${BUSY_DELAY_TEXT} Retry-After is 97 seconds. Kofra request ID: ${REQUEST_ID}.`
	},
	{
		id: 'unfamiliar-429-retryable-one-second',
		reply: problemReply(429, true, { delay: '1' }),
		expectedText: `${LIMIT_TEXT} Retry-After is 1 second.`
	},
	{
		id: 'unfamiliar-503-retryable-zero-seconds',
		reply: problemReply(503, true, { delay: '0' }),
		expectedText: `${BUSY_DELAY_TEXT} Retry-After is 0 seconds.`
	},
	{
		id: 'unfamiliar-503-retryable-no-delay',
		reply: problemReply(503, true),
		expectedText: BUSY_BRIEF_TEXT,
		forbid: /Retry-After/i
	},
	{
		id: 'unfamiliar-429-nonretryable-with-delay',
		reply: problemReply(429, false, { delay: '89', requestId: REQUEST_ID }),
		expectedText: `${DO_NOT_REPEAT_TEXT} Kofra request ID: ${REQUEST_ID}.`,
		forbid: /retry|try again|\b89\b/i
	},
	{
		id: 'unfamiliar-503-nonretryable-with-delay',
		reply: problemReply(503, false, { delay: '97' }),
		expectedText: DO_NOT_REPEAT_TEXT,
		forbid: /retry|try again|\b97\b/i
	},
	{
		id: 'unfamiliar-429-nonretryable-no-delay',
		reply: problemReply(429, false),
		expectedText: DO_NOT_REPEAT_TEXT,
		forbid: /retry|try again/i
	},
	{
		id: 'unfamiliar-503-nonretryable-no-delay',
		reply: problemReply(503, false),
		expectedText: DO_NOT_REPEAT_TEXT,
		forbid: /retry|try again/i
	},
	{
		id: 'unfamiliar-429-malformed-delay',
		reply: problemReply(429, true, { delay: '13-private-marker' }),
		expectedText: LIMIT_TEXT,
		forbid: /Retry-After|private-marker/i
	},
	{
		id: 'unfamiliar-503-http-date-delay',
		reply: problemReply(503, true, { delay: 'Wed, 21 Oct 2026 07:28:00 GMT' }),
		expectedText: BUSY_BRIEF_TEXT,
		forbid: /Retry-After/i
	},
	{
		id: 'plain-text-503-with-delay',
		reply: {
			status: 503,
			text: `upstream overloaded ${TOKEN}`,
			headers: { 'Retry-After': '42', 'Kofra-Request-Id': REQUEST_ID }
		},
		expectedText: `${BUSY_DELAY_TEXT} Retry-After is 42 seconds. Kofra request ID: ${REQUEST_ID}.`
	},
	{
		id: 'control-unfamiliar-500-with-delay',
		reply: problemReply(500, true, { code: 'unexpected_backend_fault', delay: '45' }),
		expectedText: READ_FAILED_TEXT,
		forbid: /retry|try again|\b45\b/i
	},
	{
		id: 'control-known-nonretryable-403-with-delay',
		reply: problemReply(403, true, { code: 'insufficient_scope', delay: '33' }),
		expectedMatch: /^insufficient_scope: /,
		forbid: /Retry-After|\b33\b/i
	},
	{
		id: 'control-known-nonretryable-404-with-delay',
		reply: problemReply(404, false, { code: 'bucket_not_found', delay: '33' }),
		expectedMatch: /^bucket_not_found: /,
		forbid: /Retry-After|\b33\b/i
	}
];

const PER_TOOL_CASES = [
	{
		id: 'unfamiliar-429-retryable-89',
		reply: problemReply(429, true, { delay: '89' }),
		expectedText: `${LIMIT_TEXT} Retry-After is 89 seconds.`
	},
	{
		id: 'unfamiliar-503-retryable-97',
		reply: problemReply(503, true, { delay: '97' }),
		expectedText: `${BUSY_DELAY_TEXT} Retry-After is 97 seconds.`
	},
	{
		id: 'unfamiliar-429-nonretryable-89',
		reply: problemReply(429, false, { delay: '89' }),
		expectedText: DO_NOT_REPEAT_TEXT,
		forbid: /retry|try again|\b89\b/i
	}
];

const CONCURRENT_CASES = [
	{
		tool: TOOL_BY_NAME.usage_current,
		pathname: '/v1/usage',
		reply: problemReply(429, true, { delay: '89' }),
		expectedText: `${LIMIT_TEXT} Retry-After is 89 seconds.`,
		forbid: /\b97\b|\b55\b|\b66\b|\b45\b|private-marker/i
	},
	{
		tool: TOOL_BY_NAME.bucket_get,
		pathname: `/v1/buckets/${BUCKET}`,
		reply: problemReply(503, true, { delay: '97' }),
		expectedText: `${BUSY_DELAY_TEXT} Retry-After is 97 seconds.`,
		forbid: /\b89\b|\b55\b|\b66\b|\b45\b|private-marker/i
	},
	{
		tool: TOOL_BY_NAME.buckets_list,
		pathname: '/v1/buckets',
		reply: problemReply(429, false, { delay: '55' }),
		expectedText: DO_NOT_REPEAT_TEXT,
		forbid: /retry|try again|\b55\b|\b89\b|\b97\b/i
	},
	{
		tool: TOOL_BY_NAME.keys_list,
		pathname: '/v1/keys',
		reply: problemReply(503, false, { delay: '66' }),
		expectedText: DO_NOT_REPEAT_TEXT,
		forbid: /retry|try again|\b66\b|\b89\b|\b97\b/i
	},
	{
		tool: TOOL_BY_NAME.whoami,
		pathname: '/v1/tokens/verify',
		reply: problemReply(429, true, { delay: '13-private-marker' }),
		expectedText: LIMIT_TEXT,
		forbid: /Retry-After|private-marker|\b89\b|\b97\b/i
	},
	{
		tool: TOOL_BY_NAME.usage_get,
		pathname: '/v1/usage/days',
		reply: problemReply(500, true, { code: 'unexpected_backend_fault', delay: '45' }),
		expectedText: READ_FAILED_TEXT,
		forbid: /retry|try again|\b45\b|\b89\b|\b97\b/i
	}
];

const SEQUENTIAL_PLAN = [
	...USAGE_CURRENT_CASES.map((expectation) => ({
		tool: TOOL_BY_NAME.usage_current,
		label: `usage_current (${expectation.id})`,
		reply: expectation.reply,
		expectation
	})),
	...READ_TOOLS.flatMap((tool) =>
		PER_TOOL_CASES.map((expectation) => ({
			tool,
			label: `${tool.name} (${expectation.id})`,
			reply: expectation.reply,
			expectation
		}))
	)
];

function toResponse(spec) {
	if (!spec) return new Response(null, { status: 500 });
	if (Object.hasOwn(spec, 'json')) {
		return Response.json(spec.json, { status: spec.status, headers: spec.headers });
	}
	return new Response(spec.text ?? null, { status: spec.status, headers: spec.headers });
}

function assertErrorOutcome(result, expectation, context) {
	assert.equal(result.isError, true, `${context}: expected isError=true`);
	assert.equal(result.content.length, 1, `${context}: expected one content item`);
	assert.equal(result.content[0].type, 'text', `${context}: expected text content`);
	const { text } = result.content[0];
	if (expectation.expectedText !== undefined) assert.equal(text, expectation.expectedText, context);
	if (expectation.expectedMatch !== undefined)
		assert.match(text, expectation.expectedMatch, context);
	if (expectation.forbid !== undefined) assert.doesNotMatch(text, expectation.forbid, context);
	assert.ok(!JSON.stringify(result).includes(TOKEN), `${context}: leaked bearer token`);
}

function createStdioMock(logPath, config) {
	return `
		import { appendFileSync } from 'node:fs';
		const logPath = ${JSON.stringify(logPath)};
		const config = ${JSON.stringify(config)};
		let index = 0;
		let arrived = 0;
		const barrier = Promise.withResolvers();
		globalThis.fetch = async (input, init) => {
			const request = new Request(input, init);
			appendFileSync(
				logPath,
				JSON.stringify({
					method: request.method,
					url: request.url,
					authorization: request.headers.get('Authorization'),
					cache: init?.cache ?? null,
					redirect: init?.redirect ?? null
				}) + '\\n'
			);
			let spec;
			if (config.mode === 'queue') {
				spec = config.replies[index++];
			} else {
				arrived += 1;
				if (arrived >= config.expectedConcurrent) barrier.resolve();
				await barrier.promise;
				const pathname = new URL(request.url).pathname;
				spec = Object.hasOwn(config.repliesByPath, pathname)
					? config.repliesByPath[pathname]
					: undefined;
			}
			if (!spec) return new Response(null, { status: 500 });
			if (Object.hasOwn(spec, 'json')) {
				return Response.json(spec.json, { status: spec.status, headers: spec.headers });
			}
			return new Response(spec.text ?? null, { status: spec.status, headers: spec.headers });
		};
	`;
}

function readJsonLines(path) {
	try {
		return readFileSync(path, 'utf8')
			.trim()
			.split('\n')
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	} catch (error) {
		if (error && typeof error === 'object' && error.code === 'ENOENT') return [];
		throw error;
	}
}

function assertStdioFetchOptions(recorded, expectedCount) {
	assert.equal(recorded.length, expectedCount);
	for (const entry of recorded) {
		assert.equal(entry.cache, 'no-store');
		assert.equal(entry.redirect, 'manual');
	}
}

async function withStdioClient(prefix, config, run) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	const logPath = join(dir, 'requests.jsonl');
	const mockApi = createStdioMock(logPath, config);
	const client = new Client({ name: prefix, version: '0.0.0' });
	try {
		await client.connect(
			new StdioClientTransport({
				command: process.execPath,
				args: ['--import', `data:text/javascript,${encodeURIComponent(mockApi)}`, STDIO_ENTRYPOINT],
				env: { KOFRA_API_TOKEN: TOKEN }
			})
		);
		await run(client, logPath);
	} finally {
		try {
			await client.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
}

async function startLocalWorker(handler, requests, parentFetches) {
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
		requests.push({
			method: request.method,
			url: request.url,
			authorization: request.headers.get('Authorization')
		});
		return toResponse(await handler(request));
	};
	return new Miniflare({
		workers: [
			{
				config: {
					name: 'kofra-mcp-read-retry-test',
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
}

async function withWorkerClient(era, handler, run) {
	const requests = [];
	const parentFetches = [];
	const runtime = await startLocalWorker(handler, requests, parentFetches);
	const client = new Client(
		{ name: `kofra-mcp-worker-retry-${era}`, version: '0.0.0' },
		era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}
	);
	try {
		await client.connect(
			new StreamableHTTPClientTransport(new URL('/mcp', await runtime.ready), {
				requestInit: { headers: { Authorization: AUTHORIZATION } }
			})
		);
		assert.equal(client.getProtocolEra(), era);
		await run(client, requests);
		assert.deepEqual(parentFetches, []);
	} finally {
		try {
			await client.close();
		} finally {
			await runtime.dispose();
		}
	}
}

async function runSequentialMatrix(client, getRequests, transportLabel) {
	await SEQUENTIAL_PLAN.reduce(async (previous, step, index) => {
		await previous;
		const result = await client.callTool({ name: step.tool.name, arguments: step.tool.args });
		const context = `${transportLabel} ${step.label}`;
		assertErrorOutcome(result, step.expectation, context);
		const seen = getRequests();
		assert.equal(seen.length, index + 1, `${context}: expected exactly one upstream GET`);
		assert.deepEqual(
			seen.at(-1),
			{ method: 'GET', url: step.tool.url, authorization: AUTHORIZATION },
			`${context}: unexpected upstream request`
		);
	}, Promise.resolve());
}

async function runConcurrentIsolation(client, getRequests, transportLabel) {
	const results = await Promise.all(
		CONCURRENT_CASES.map(({ tool }) => client.callTool({ name: tool.name, arguments: tool.args }))
	);
	for (let i = 0; i < CONCURRENT_CASES.length; i += 1) {
		const testCase = CONCURRENT_CASES[i];
		assertErrorOutcome(results[i], testCase, `${transportLabel} concurrent ${testCase.tool.name}`);
	}
	const seen = getRequests();
	assert.equal(seen.length, CONCURRENT_CASES.length, `${transportLabel} concurrent request count`);
	assert.deepEqual(
		seen.map(({ method, url, authorization }) => `${method} ${url} ${authorization}`).toSorted(),
		CONCURRENT_CASES.map(({ tool }) => `GET ${tool.url} ${AUTHORIZATION}`).toSorted(),
		`${transportLabel} concurrent upstream requests`
	);
}

describe('workspace read Retry-After and retryable guidance across real transports', () => {
	it('preserves Retry-After delays and nonretryable controls over stdio without retries', async () => {
		await withStdioClient(
			'kofra-mcp-stdio-retry-',
			{ mode: 'queue', replies: SEQUENTIAL_PLAN.map(({ reply }) => reply) },
			async (client, logPath) => {
				await runSequentialMatrix(
					client,
					() =>
						readJsonLines(logPath).map(({ method, url, authorization }) => ({
							method,
							url,
							authorization
						})),
					'stdio'
				);
				assertStdioFetchOptions(readJsonLines(logPath), SEQUENTIAL_PLAN.length);
			}
		);
	});

	it('isolates concurrent Retry-After delays and nonretryable flags over stdio', async () => {
		const repliesByPath = Object.fromEntries(
			CONCURRENT_CASES.map(({ pathname, reply }) => [pathname, reply])
		);
		await withStdioClient(
			'kofra-mcp-stdio-retry-concurrent-',
			{ mode: 'concurrent', repliesByPath, expectedConcurrent: CONCURRENT_CASES.length },
			async (client, logPath) => {
				await runConcurrentIsolation(
					client,
					() =>
						readJsonLines(logPath).map(({ method, url, authorization }) => ({
							method,
							url,
							authorization
						})),
					'stdio'
				);
				assertStdioFetchOptions(readJsonLines(logPath), CONCURRENT_CASES.length);
			}
		);
	});

	for (const era of ['modern', 'legacy']) {
		it(`preserves Retry-After delays and nonretryable controls over local Worker (${era} era)`, async () => {
			const queue = SEQUENTIAL_PLAN.map(({ reply }) => reply);
			await withWorkerClient(
				era,
				() => queue.shift(),
				async (client, requests) => {
					await runSequentialMatrix(client, () => requests, `worker-${era}`);
					assert.equal(requests.length, SEQUENTIAL_PLAN.length);
				}
			);
		});

		it(`isolates concurrent Retry-After delays and nonretryable flags over local Worker (${era} era)`, async () => {
			const repliesByPath = Object.fromEntries(
				CONCURRENT_CASES.map(({ pathname, reply }) => [pathname, reply])
			);
			let arrived = 0;
			const barrier = Promise.withResolvers();
			await withWorkerClient(
				era,
				async (request) => {
					arrived += 1;
					if (arrived >= CONCURRENT_CASES.length) barrier.resolve();
					await barrier.promise;
					const pathname = new URL(request.url).pathname;
					return Object.hasOwn(repliesByPath, pathname) ? repliesByPath[pathname] : undefined;
				},
				async (client, requests) => {
					await runConcurrentIsolation(client, () => requests, `worker-${era}`);
				}
			);
		});
	}
});
