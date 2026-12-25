import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	deploy,
	destroyPreview,
	parseJsonc,
	releaseConfig,
	releaseSettings,
	deployedVersion,
	routeMatchesHost,
	smokePublic
} from '../tools/release/mcp-release.mjs';
import {
	checkCanary,
	mcpClient,
	readCapped,
	readMcpReply,
	ReleaseError,
	versionedFetch
} from '../tools/release/smoke-checks.mjs';
import checker, {
	checkerKey,
	checkerProof,
	checkerTrigger,
	PROOF_HEADER,
	TRIGGER_HEADER
} from '../tools/release/canary-worker.mjs';
import { deleteChecker, runChecker } from '../tools/release/checker.mjs';
import { call } from './helpers';

const HOST = 'mcp-staging.kofra.app';
const TOKEN = 'release-canary-token-0123456789abcdef';
const WORKSPACE = 'ws_fixture';
const NOW = Date.parse('2026-06-01T00:00:00Z');
const DAY_MS = 86_400_000;
const FUTURE = new Date(NOW + 60 * DAY_MS).toISOString();
const VERSION = '0f6a2b4c-1d3e-4f50-8a9b-0c1d2e3f4a5b';
const EARLIER = '11111111-2222-4333-8444-555555555555';
let served = VERSION;
let stale = 0;

beforeEach(() => {
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	served = VERSION;
	stale = 0;
});

function stagingApi(info: Record<string, unknown>) {
	const seen: string[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string | URL, init?: RequestInit) => {
			const request = new Request(url, init);
			const target = new URL(request.url);
			seen.push(`${target.origin}${target.pathname}`);
			if (request.headers.get('Authorization') !== `Bearer ${TOKEN}`)
				return Response.json({ status: 401, code: 'unauthenticated' }, { status: 401 });
			if (target.pathname === '/v1/tokens/verify') return Response.json(info);
			if (target.pathname === '/v1/buckets') return Response.json({ data: [], next_cursor: null });
			if (target.pathname === '/v1/usage') {
				return Response.json({
					as_of: FUTURE,
					stored_bytes: 0,
					object_count: 0,
					storage_limit_bytes: null,
					over_limit: null,
					upload_24h: {
						limit_bytes: null,
						used_bytes: 0,
						remaining_bytes: null,
						resets_at: FUTURE
					},
					downloads: { period_start: FUTURE, allowance_bytes: null, used_bytes: 0, over_bytes: 0 },
					open_uploads: { count: 0, limit: 1000 }
				});
			}
			if (target.pathname === '/v1/usage/days')
				return Response.json({ data: [], next_cursor: null });
			return Response.json({ status: 403, code: 'insufficient_scope' }, { status: 403 });
		})
	);
	return seen;
}

// Requests after the index readiness check can still reach the earlier version.
function releaseWorker(request: Request) {
	const earlier = stale > 0 && new URL(request.url).pathname !== '/';
	if (earlier) stale--;
	return call(request, undefined, {
		KOFRA_API_ORIGIN: 'https://api-staging.kofra.app',
		CF_VERSION_METADATA: { id: earlier ? EARLIER : served }
	});
}

const base = `https://${HOST}`;
const publicOptions = { base, version: VERSION, waitMs: 0 };
const fixture = { token: TOKEN, workspace: WORKSPACE, version: VERSION };
const publicFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
	const request = new Request(input, init);
	expect(new URL(request.url).origin).toBe(base);
	expect(request.headers.has('Authorization')).toBe(false);
	return releaseWorker(request);
});
const bindingFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
	const request = new Request(input, init);
	expect(request.url).toBe('https://kofra-mcp.invalid/mcp');
	expect(request.headers.has('Authorization')).toBe(true);
	return releaseWorker(request);
});

const info = {
	id: 'tok_01jd3p5d9v1n6z8r0t2v4x6y8a',
	workspace_id: WORKSPACE,
	scopes: ['usage:read', 'buckets:read'],
	buckets: null,
	allowed_ips: null,
	agent: false,
	expires_at: FUTURE
};

describe('release settings', () => {
	it('binds each target to its Worker, API and hostname', () => {
		expect(releaseSettings({ TARGET: 'production', MCP_HOST: 'mcp.kofra.app' })).toEqual({
			target: 'production',
			host: 'mcp.kofra.app',
			worker: 'kofra-mcp-docs',
			api: 'https://api.kofra.app'
		});
		expect(releaseSettings({ TARGET: 'preview', STAGE: 'pr-17' })).toEqual({
			target: 'preview',
			host: '',
			preview: true,
			worker: 'ts-kofra-mcp-pr17',
			api: 'https://api-staging.kofra.app'
		});
		for (const settings of [
			{ TARGET: 'production', MCP_HOST: HOST },
			{ TARGET: 'production', MCP_HOST: 'mcp.example.com' },
			{ TARGET: 'production', MCP_HOST: 'kofra.app' },
			{ TARGET: 'production' },
			{ TARGET: 'staging', MCP_HOST: HOST },
			{ TARGET: 'preview', MCP_HOST: HOST },
			{ TARGET: 'preview', STAGE: 'main' },
			{ TARGET: 'preview', STAGE: 'pr-0' },
			{ TARGET: 'preview', STAGE: 'pr-1-x' }
		]) {
			expect(() => releaseSettings(settings)).toThrow();
		}
	});

	it('serves a preview Worker on workers.dev and production only on its Custom Domain', () => {
		const source = parseJsonc(readFileSync('wrangler.jsonc', 'utf8'));
		const files = ['index.js', `${'a'.repeat(40)}-content.json`];
		expect(
			releaseConfig(source, releaseSettings({ TARGET: 'preview', STAGE: 'pr-9' }), files)
		).toMatchObject({
			name: 'ts-kofra-mcp-pr9',
			workers_dev: true,
			preview_urls: false,
			vars: { KOFRA_API_ORIGIN: 'https://api-staging.kofra.app' }
		});
		expect(
			releaseConfig(
				source,
				releaseSettings({ TARGET: 'production', MCP_HOST: 'mcp.kofra.app' }),
				files
			)
		).toMatchObject({ name: 'kofra-mcp-docs', workers_dev: false });
	});

	it('uploads the CI bundle unchanged with no workers.dev route', () => {
		const source = parseJsonc(readFileSync('wrangler.jsonc', 'utf8'));
		const files = ['index.js', `${'a'.repeat(40)}-content.json`, 'index.js.map', 'README.md'];
		const config = releaseConfig(
			source,
			releaseSettings({ TARGET: 'production', MCP_HOST: 'mcp.kofra.app' }),
			files
		);
		expect(config).toMatchObject({
			name: 'kofra-mcp-docs',
			main: 'index.js',
			no_bundle: true,
			workers_dev: false,
			preview_urls: false,
			vars: { KOFRA_API_ORIGIN: 'https://api.kofra.app' },
			worker_loaders: [{ binding: 'PRIVATE_API' }],
			version_metadata: { binding: 'CF_VERSION_METADATA' },
			observability: {
				enabled: true,
				redact_query_string: true,
				logs: { enabled: true, invocation_logs: false, persist: true },
				traces: { enabled: true, persist: true }
			},
			compatibility_date: source.compatibility_date,
			compatibility_flags: source.compatibility_flags
		});
		expect(config).not.toHaveProperty('routes');
		expect(() =>
			releaseConfig(source, releaseSettings({ TARGET: 'production', MCP_HOST: 'mcp.kofra.app' }), [
				'index.js'
			])
		).toThrow();
	});
});

describe('release smoke', () => {
	it('probes the public host without sending any bearer or calling the API', async () => {
		const seen = stagingApi(info);
		await smokePublic(publicOptions, publicFetch as typeof fetch);
		expect(seen).toEqual([]);
	});

	it('reads the fixture through the binding with the scoped canary token', async () => {
		const seen = stagingApi(info);
		await checkCanary(fixture, bindingFetch);
		expect(seen).toContain('https://api-staging.kofra.app/v1/buckets');
		expect(seen).toContain('https://api-staging.kofra.app/v1/usage');
		expect(seen).toContain('https://api-staging.kofra.app/v1/usage/days');
		expect(seen.every((url) => url.startsWith('https://api-staging.kofra.app/'))).toBe(true);
		expect(seen).toContain('https://api-staging.kofra.app/v1/tokens/verify');
	});

	it('fails for a token of another workspace, a wider scope or a near expiry', async () => {
		for (const [bad, reason] of [
			[{ ...info, workspace_id: 'ws_member' }, 'another workspace'],
			[{ ...info, scopes: ['buckets:read', 'usage:read', 'keys:write'] }, 'not read-only'],
			[{ ...info, expires_at: new Date(NOW + 13 * DAY_MS).toISOString() }, 'rotate']
		] as const) {
			stagingApi(bad);
			await expect(checkCanary(fixture, bindingFetch)).rejects.toThrow(reason);
		}
	});

	it('fails while another Worker version answers', async () => {
		stagingApi(info);
		served = EARLIER;
		await expect(smokePublic(publicOptions, publicFetch as typeof fetch)).rejects.toThrow(
			'did not start serving'
		);
		await expect(checkCanary(fixture, bindingFetch, { pauseMs: 0 })).rejects.toThrow(
			'another Worker version'
		);
		await expect(
			smokePublic({ ...publicOptions, version: '' }, publicFetch as typeof fetch)
		).rejects.toThrow('RELEASE_VERSION');
	});

	it('resends requests that the earlier version still answers', async () => {
		stagingApi(info);
		stale = 3;
		await smokePublic({ ...publicOptions, settle: { pauseMs: 0 } }, publicFetch as typeof fetch);
		expect(stale).toBe(0);
		stale = 3;
		await checkCanary(fixture, bindingFetch, { pauseMs: 0 });
		expect(stale).toBe(0);
		stale = 30;
		await expect(checkCanary(fixture, bindingFetch, { pauseMs: 0 })).rejects.toThrow(
			'another Worker version'
		);
	});

	it('fails when the refusals come from an outage rather than auth or scope', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string | URL, init?: RequestInit) => {
				const request = new Request(url, init);
				const path = new URL(request.url).pathname;
				if (request.headers.get('Authorization') !== `Bearer ${TOKEN}`)
					return Response.json({ code: 'service_unavailable' }, { status: 503 });
				if (path === '/v1/tokens/verify') return Response.json(info);
				if (path === '/v1/buckets') return Response.json({ data: [], next_cursor: null });
				if (path === '/v1/usage/days') return Response.json({ data: [], next_cursor: null });
				return Response.json({ code: 'service_unavailable' }, { status: 503 });
			})
		);
		await expect(checkCanary(fixture, bindingFetch)).rejects.toThrow('unauthenticated');
	});

	it('fails for a bucket-restricted token', async () => {
		stagingApi({ ...info, buckets: ['other'] });
		await expect(checkCanary(fixture, bindingFetch)).rejects.toThrow('restricted');
	});

	it('requires the canary settings', async () => {
		stagingApi(info);
		await expect(checkCanary({ ...fixture, token: '' }, bindingFetch)).rejects.toThrow(
			'MCP_CANARY_TOKEN'
		);
	});
});

describe('checker lifecycle', () => {
	const triggerUrl = 'https://checker.example.workers.dev/check';
	const account = '0'.repeat(32);
	const name = `ts-kofra-mcp-releasecanary-checker-${'0'.repeat(24)}`;
	const scriptPath = `/accounts/${account}/workers/scripts/${name}`;
	const wrongVersion = '11111111-2222-4333-8444-555555555555';

	it('does not delete a PR test Worker', async () => {
		const api = vi.fn();
		await expect(
			deleteChecker(api, account, name.replace('releasecanary', 'pr11'))
		).rejects.toThrow('Invalid release checker name');
		expect(api).not.toHaveBeenCalled();
	});

	it('requires a valid trigger within the checker lifetime', async () => {
		const fetch = vi.fn();
		const secret = btoa('x'.repeat(32));
		const trigger = await checkerTrigger(await checkerKey(secret));
		const settings = {
			CHECKER_KEY: secret,
			CHECKER_EXPIRES_AT: NOW + 60_000,
			RELEASE_WORKER: { fetch }
		};
		const makeRequest = (value: string) =>
			new Request(triggerUrl, { method: 'POST', headers: { [TRIGGER_HEADER]: value } });
		expect((await checker.fetch(makeRequest(btoa('y'.repeat(32))), settings)).status).toBe(404);
		expect(
			(await checker.fetch(makeRequest(trigger), { ...settings, CHECKER_EXPIRES_AT: 0 })).status
		).toBe(404);
		expect(fetch).not.toHaveBeenCalled();
	});

	it('tells the trigger only a fixed reason for a failed canary', async () => {
		const secret = btoa('x'.repeat(32));
		const trigger = await checkerTrigger(await checkerKey(secret));
		const response = await checker.fetch(
			new Request(triggerUrl, { method: 'POST', headers: { [TRIGGER_HEADER]: trigger } }),
			{
				CHECKER_KEY: secret,
				CHECKER_EXPIRES_AT: NOW + 60_000,
				MCP_CANARY_TOKEN: TOKEN,
				MCP_CANARY_WORKSPACE: WORKSPACE,
				RELEASE_VERSION: VERSION,
				RELEASE_WORKER: {
					fetch: async () => {
						throw new Error(`upstream refused ${TOKEN}`);
					}
				}
			}
		);
		expect(response.status).toBe(500);
		expect([...response.headers]).toEqual([
			['cache-control', 'no-store'],
			['content-type', 'text/plain; charset=utf-8']
		]);
		expect(await response.text()).toBe('The release checks failed unexpectedly');
	});

	it('records the checker name before its upload starts', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'kofra-mcp-checker-'));
		const output = join(dir, 'output');
		const recorded: string[] = [];
		const api = vi.fn(async (path: string, init?: { method?: string }) => {
			if (path.endsWith('/workers/subdomain')) return { subdomain: 'fixture' };
			if (init?.method === 'PUT') {
				recorded.push(readFileSync(output, 'utf8'));
				throw new Error('upload interrupted');
			}
			return null;
		});
		try {
			await expect(
				runChecker({
					...fixture,
					account,
					name,
					api,
					worker: 'release-target',
					compatibility_date: '2026-11-19',
					output
				})
			).rejects.toThrow('upload interrupted');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		expect(recorded).toEqual([`checker=${name}\n`]);
	});

	it.each([
		['pass', null],
		['wrong-version', 'no signed success proof: A response came from another Worker version'],
		['binding-error', 'no signed success proof: The release checks failed unexpectedly'],
		['noisy-reason', 'no signed success proof: first ::warning::injected x'],
		['wrong-proof-version', 'no signed success proof'],
		['unsigned', 'no signed success proof'],
		['upload-uncertain', 'upload interrupted'],
		['trigger-timeout', 'Private canary invocation timed out']
	])('deletes the checker and reads back its absence after %s', async (scenario, expectedError) => {
		stagingApi(info);
		let bindings: Record<string, unknown> = {};
		let uploaded = false;
		const api = vi.fn(async (path: string, init?: { method?: string; body?: FormData }) => {
			if (path.endsWith('/workers/subdomain')) return { subdomain: 'fixture' };
			if (path === `${scriptPath}/settings`) return uploaded ? {} : null;
			if (path.endsWith('/subdomain')) return { enabled: true, previews_enabled: false };
			expect(path).toBe(scriptPath);
			if (init?.method === 'DELETE') {
				uploaded = false;
				return;
			}
			expect(init?.method).toBe('PUT');
			const metadata = JSON.parse(String(init?.body?.get('metadata')));
			expect(metadata.bindings).toContainEqual({
				name: 'RELEASE_WORKER',
				type: 'service',
				service: 'release-target',
				environment: 'production'
			});
			expect(metadata.bindings).toContainEqual({
				name: 'MCP_CANARY_TOKEN',
				type: 'secret_text',
				text: TOKEN
			});
			bindings = Object.fromEntries(
				metadata.bindings.map(({ name, text }: { name: string; text?: string }) => [name, text])
			);
			uploaded = true;
			if (scenario === 'upload-uncertain') throw new Error('upload interrupted');
		});
		const fetchTrigger = vi.fn(async (input: string, init: RequestInit) => {
			const request = new Request(input, init);
			expect(request.url).toBe(`https://${name}.fixture.workers.dev/check`);
			expect(request.headers.has('Authorization')).toBe(false);
			expect(request.headers.get(TRIGGER_HEADER)).not.toContain(TOKEN);
			if (scenario === 'unsigned') return new Response(null, { status: 204 });
			if (scenario === 'noisy-reason')
				return new Response(`first\n::warning::injected\u0007${'x'.repeat(300)}`, { status: 500 });
			if (scenario === 'wrong-proof-version') {
				const key = await checkerKey(String(bindings.CHECKER_KEY));
				return new Response(null, {
					status: 204,
					headers: { [PROOF_HEADER]: await checkerProof(key, wrongVersion) }
				});
			}
			if (scenario === 'trigger-timeout')
				throw new DOMException('request timed out', 'TimeoutError');
			if (scenario === 'wrong-version') served = wrongVersion;
			const release =
				scenario === 'binding-error'
					? { fetch: () => Promise.reject(new Error(`upstream quoted ${TOKEN}`)) }
					: { fetch: bindingFetch };
			return checker.fetch(request, { ...bindings, RELEASE_WORKER: release });
		});
		// The Worker resends wrong-version answers; skip its default pauses between attempts.
		if (scenario === 'wrong-version') {
			vi.stubGlobal('setTimeout', (resume: () => void) => setImmediate(resume));
			bindingFetch.mockClear();
		}
		const result = runChecker({
			...fixture,
			account,
			name,
			api,
			worker: 'release-target',
			compatibility_date: '2026-11-19',
			fetch: fetchTrigger as typeof fetch,
			waitMs: 0
		});
		if (expectedError) await expect(result).rejects.toThrow(expectedError);
		else await expect(result).resolves.toBeUndefined();
		// The reason is one printable line of at most 200 characters, naming no error detail.
		const message = await result.then(
			() => '',
			(error: Error) => error.message
		);
		expect(message).toMatch(/^[\x20-\x7e]*$/);
		expect(message).not.toContain(TOKEN);
		expect(message.length).toBeLessThanOrEqual(260);
		if (scenario === 'wrong-version') expect(bindingFetch).toHaveBeenCalledTimes(30);
		if (scenario === 'trigger-timeout') expect(fetchTrigger).toHaveBeenCalledTimes(1);
		expect(api.mock.calls.slice(-2)).toEqual([
			[scriptPath, { method: 'DELETE', allowMissingWorker: true }],
			[`${scriptPath}/settings`, { allowMissingWorker: true }]
		]);
	});
});

describe('route guard', () => {
	it('treats exact and wildcard routes on the hostname as conflicts', () => {
		for (const pattern of [
			'mcp.kofra.app/*',
			'mcp.kofra.app/mcp',
			'*.kofra.app/*',
			'*kofra.app/*',
			'*mcp.kofra.app/*',
			'MCP.kofra.app/*',
			'https://mcp.kofra.app/mcp',
			'http://*.kofra.app/*'
		]) {
			expect(routeMatchesHost(pattern, 'mcp.kofra.app')).toBe(true);
		}
		for (const pattern of [
			'kofra.app/*',
			'api.kofra.app/*',
			'www.kofra.app/mcp',
			'*.example.com/*'
		]) {
			expect(routeMatchesHost(pattern, 'mcp.kofra.app')).toBe(false);
		}
	});

	it('fails the deploy when a route on the hostname appears during it', async () => {
		const bundle = mkdtempSync(join(tmpdir(), 'kofra-mcp-bundle-'));
		writeFileSync(join(bundle, 'index.js'), '');
		writeFileSync(join(bundle, `${'a'.repeat(40)}-content.json`), '');
		const routes: { pattern: string }[] = [];
		let domains: unknown[] = [];
		const cloudflare = (url: string, init: RequestInit) => {
			const path = new URL(url).pathname;
			if (path.endsWith('/workers/routes')) return routes;
			if (path.endsWith('/zones')) return [{ id: 'zone' }];
			if (path.endsWith('/dns_records')) return [];
			if (path.endsWith('/deployments'))
				return { deployments: [{ versions: [{ version_id: VERSION, percentage: 100 }] }] };
			if (path.endsWith('/subdomain')) return { enabled: false, previews_enabled: false };
			if (init.method === 'PUT') domains = [JSON.parse(String(init.body))];
			return domains;
		};
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string, init: RequestInit) =>
				Response.json({ success: true, result: cloudflare(url, init) })
			)
		);
		const wrangler = () => {
			routes.push({ pattern: 'mcp.kofra.app/*' });
			return VERSION;
		};
		const env = {
			TARGET: 'production',
			MCP_HOST: 'mcp.kofra.app',
			CLOUDFLARE_ACCOUNT_ID: '0'.repeat(32),
			CLOUDFLARE_API_TOKEN: 'cloudflare-token'
		};
		try {
			await expect(deploy(env, { bundle, wrangler })).rejects.toThrow(
				'A Workers Route matches the release hostname'
			);
		} finally {
			rmSync(bundle, { recursive: true, force: true });
		}
	});
});

describe('preview teardown', () => {
	it('deletes only the preview Worker and counts one already gone as removed', async () => {
		const account = '0'.repeat(32);
		const cloudflare = vi.fn(async (_url: string, _init: RequestInit) =>
			Response.json({ success: false, errors: [{ code: 10007 }] }, { status: 404 })
		);
		vi.stubGlobal('fetch', cloudflare);
		const env = {
			TARGET: 'production',
			MCP_HOST: 'mcp.kofra.app',
			STAGE: 'pr-9',
			CLOUDFLARE_ACCOUNT_ID: account,
			CLOUDFLARE_API_TOKEN: 'cloudflare-token'
		};
		await expect(destroyPreview(env)).resolves.toBeUndefined();
		expect(cloudflare.mock.calls.map(([url, init]) => `${init.method} ${url}`)).toEqual([
			`DELETE https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/ts-kofra-mcp-pr9?force=true`
		]);
		cloudflare.mockImplementation(async () =>
			Response.json({ success: false, errors: [{ code: 10000 }] }, { status: 403 })
		);
		await expect(destroyPreview(env)).rejects.toThrow('HTTP 403');
	});
});

describe('MCP reply reader', () => {
	const sse = (chunks: string[]) =>
		new Response(
			new ReadableStream({
				start(controller) {
					for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
				}
			}),
			{ headers: { 'Content-Type': 'text/event-stream' } }
		);

	it('joins multi-line data fields and stops at the matching id on an open stream', async () => {
		const reply = await readMcpReply(
			sse([
				'event: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n',
				'data: {"jsonrpc":"2.0",\ndata: "id":3,"result":{"ok":true}}\n\n'
			]),
			3
		);
		expect(reply).toEqual({ jsonrpc: '2.0', id: 3, result: { ok: true } });
	});

	it('keeps a CRLF split across chunks inside one event', async () => {
		const reply = await readMcpReply(
			sse(['data: {"jsonrpc":"2.0",\r', '\ndata: "id":4,"result":{}}\r\n\r\n']),
			4
		);
		expect(reply).toEqual({ jsonrpc: '2.0', id: 4, result: {} });
	});

	it('ends an event at a final CR pair on a stream left open', async () => {
		const reply = await readMcpReply(sse(['data: {"jsonrpc":"2.0","id":6,"result":{}}\r\r']), 6);
		expect(reply).toEqual({ jsonrpc: '2.0', id: 6, result: {} });
	});

	it('ignores an event the stream never completes', async () => {
		const closed = new Response('data: {"jsonrpc":"2.0","id":5,"result":{}}\n', {
			headers: { 'Content-Type': 'text/event-stream' }
		});
		expect(await readMcpReply(closed, 5)).toBeNull();
	});

	it('refuses an answer over the size limit by its declared or read length', async () => {
		const declared = new Response('{}', { headers: { 'Content-Length': '1000001' } });
		await expect(readCapped(declared)).rejects.toThrow('size limit');
		await expect(readCapped(new Response('x'.repeat(1_000_001)))).rejects.toThrow('size limit');
	});

	it('caps SSE answers by bytes, not characters', async () => {
		const big = new Response(`data: "${'é'.repeat(600_000)}"\n\n`, {
			headers: { 'Content-Type': 'text/event-stream' }
		});
		await expect(readMcpReply(big, 1)).rejects.toThrow('size limit');
	});

	it('reads a JSON reply', async () => {
		expect(await readMcpReply(Response.json({ jsonrpc: '2.0', id: 1, result: {} }), 1)).toEqual({
			jsonrpc: '2.0',
			id: 1,
			result: {}
		});
	});
});

describe('response cleanup', () => {
	const OVER_LIMIT = new Uint8Array(1_000_001);
	const SSE = { 'Content-Type': 'text/event-stream' };
	const cleanups = [
		[
			'throws',
			() => {
				throw new Error('cancel threw');
			}
		],
		['rejects', () => Promise.reject(new Error('cancel rejected'))],
		['never settles', () => new Promise<void>(() => {})]
	] as const;
	const unhandled = vi.fn();

	beforeEach(() => {
		vi.useFakeTimers({ now: NOW });
		unhandled.mockClear();
		process.on('unhandledRejection', unhandled);
	});

	afterEach(() => {
		process.off('unhandledRejection', unhandled);
	});

	function openBody(cancel: () => Promise<void>, chunk?: Uint8Array) {
		return new ReadableStream<Uint8Array>({
			start(controller) {
				if (chunk) controller.enqueue(chunk);
			},
			cancel
		});
	}

	function client(replies: Record<string, () => Response>) {
		const sent: string[] = [];
		const transport = async (_input: URL, init: RequestInit) => {
			const { method, id } = JSON.parse(String(init.body)) as { method: string; id?: number };
			sent.push(method);
			const response =
				replies[method]?.() ??
				Response.json({
					jsonrpc: '2.0',
					id,
					result: { serverInfo: {}, protocolVersion: '2025-06-18', tools: [{ name: 'docs_read' }] }
				});
			response.headers.set('Kofra-MCP-Version', VERSION);
			response.headers.set('Kofra-Request-Id', EARLIER);
			return response;
		};
		return { sent, mcp: mcpClient(base, '/docs', versionedFetch(transport, VERSION)) };
	}

	// The replies need no timers, so work that has not settled after this flush is stuck.
	async function outcome(work: Promise<unknown>) {
		let result: unknown = 'stuck';
		const settle = (value: unknown) => {
			result = value;
		};
		work.then(settle, settle);
		await vi.advanceTimersByTimeAsync(0);
		expect(unhandled).not.toHaveBeenCalled();
		return result;
	}

	it.each(cleanups)('continues after a 202 notification whose cleanup %s', async (_, cleanup) => {
		const cancel = vi.fn(cleanup);
		const { sent, mcp } = client({
			'notifications/initialized': () => new Response(openBody(cancel), { status: 202 })
		});
		expect(await outcome(mcp.connect())).toBeUndefined();
		expect(await outcome(mcp.tools())).toEqual(['docs_read']);
		expect(cancel).toHaveBeenCalledOnce();
		expect(sent).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
	});

	describe.each([
		['declared', undefined, { 'Content-Length': '1000001' }],
		['streamed', OVER_LIMIT, {}],
		['streamed SSE', OVER_LIMIT, SSE]
	] as const)('of a %s oversized reply', (_length, chunk, headers) => {
		it.each(cleanups)('keeps the size-limit error when it %s', async (_, cleanup) => {
			const cancel = vi.fn(cleanup);
			const { sent, mcp } = client({
				'tools/list': () => new Response(openBody(cancel, chunk), { headers })
			});
			const error = await outcome(mcp.tools());
			expect(error).toBeInstanceOf(ReleaseError);
			expect(error).toHaveProperty('message', 'A smoke response exceeded the size limit');
			expect(cancel).toHaveBeenCalledOnce();
			expect(sent).toEqual(['tools/list']);
		});
	});

	it('returns a matched SSE reply when the open stream never finishes cancelling', async () => {
		const cancel = vi.fn(() => new Promise<void>(() => {}));
		const event = 'data: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\n\n';
		const { mcp } = client({
			'tools/list': () =>
				new Response(openBody(cancel, new TextEncoder().encode(event)), { headers: SSE })
		});
		expect(await outcome(mcp.tools())).toEqual([]);
		expect(cancel).toHaveBeenCalledOnce();
	});

	it('survives a transport body whose cancel throws synchronously', async () => {
		const broken = (init: ResponseInit) => () => {
			const response = new Response(
				openBody(async () => {}),
				init
			);
			vi.spyOn(response.body!, 'cancel').mockImplementation(() => {
				throw new Error('cancel threw');
			});
			return response;
		};
		const { mcp } = client({
			'notifications/initialized': broken({ status: 202 }),
			'tools/list': broken({ headers: { 'Content-Length': '1000001' } })
		});
		expect(await outcome(mcp.connect())).toBeUndefined();
		expect(await outcome(mcp.tools())).toHaveProperty(
			'message',
			'A smoke response exceeded the size limit'
		);
	});
});

describe('deployed version', () => {
	it('takes the one version ID Wrangler reports for the deploy', () => {
		const id = '0f6a2b4c-1d3e-4f50-8a9b-0c1d2e3f4a5b';
		const line = (entry: object) => JSON.stringify(entry);
		expect(
			deployedVersion(
				[
					line({ type: 'wrangler-session', version: 1 }),
					line({ type: 'deploy', version_id: id })
				].join('\n')
			)
		).toBe(id);
		expect(deployedVersion(line({ type: 'deploy', version_id: 'latest' }))).toBeUndefined();
		expect(
			deployedVersion(
				[line({ type: 'deploy', version_id: id }), line({ type: 'deploy', version_id: id })].join(
					'\n'
				)
			)
		).toBeUndefined();
	});
});
