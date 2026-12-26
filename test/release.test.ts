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
const REQUEST_ID = '22222222-3333-4444-8555-666666666666';
const DEFAULT_ATTEMPTS = 30;
const DEFAULT_PAUSE_MS = 2_000;
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_TIMER_MS = 2_147_483_647;
let served = VERSION;

function erroredResponse(init: ResponseInit = {}): Response {
	return new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.error(new TypeError('terminated'));
			}
		}),
		init
	);
}

function stuckCancelResponse(init: ResponseInit = {}): {
	response: Response;
	cancelCalled: () => boolean;
} {
	let called = false;
	const stream = new ReadableStream<Uint8Array>({
		cancel() {
			called = true;
			return new Promise<void>(() => {});
		}
	});
	return {
		response: new Response(stream, init),
		cancelCalled: () => called
	};
}

function trackedResponse(
	body: string,
	init: ResponseInit = {}
): { response: Response; cancelled: () => boolean } {
	let wasCancelled = false;
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			if (body) controller.enqueue(new TextEncoder().encode(body));
			controller.close();
		},
		cancel() {
			wasCancelled = true;
		}
	});
	return {
		response: new Response(stream, init),
		cancelled: () => wasCancelled
	};
}

function trackBody(response: Response): { response: Response; cancelled: () => boolean } {
	let wasCancelled = false;
	const source = response.body;
	if (!source) return { response, cancelled: () => wasCancelled };
	const reader = source.getReader();
	const stream = new ReadableStream<Uint8Array>({
		async pull(controller) {
			const { done, value } = await reader.read();
			if (done) controller.close();
			else controller.enqueue(value);
		},
		async cancel(reason) {
			wasCancelled = true;
			await reader.cancel(reason);
		}
	});
	return {
		response: new Response(stream, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers
		}),
		cancelled: () => wasCancelled
	};
}

async function rpcMethod(request: Request): Promise<string> {
	const raw = await request.clone().text();
	if (!raw) return '';
	const parsed = JSON.parse(raw) as { method?: string; params?: { name?: string } };
	return parsed.method === 'tools/call'
		? `tools/call:${parsed.params?.name ?? ''}`
		: (parsed.method ?? '');
}

function settleOutcome<T>(
	promise: Promise<T>
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
	return promise.then(
		(value) => ({ ok: true as const, value }),
		(error: unknown) => ({ ok: false as const, error })
	);
}

beforeEach(() => {
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	served = VERSION;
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

function workerCall(request: Request, version = VERSION) {
	return call(request, undefined, {
		KOFRA_API_ORIGIN: 'https://api-staging.kofra.app',
		CF_VERSION_METADATA: { id: version }
	});
}

function releaseWorker(request: Request) {
	return workerCall(request, served);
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
		vi.useFakeTimers({ now: NOW });
		stagingApi(info);
		served = EARLIER;
		await expect(smokePublic(publicOptions, publicFetch as typeof fetch)).rejects.toThrow(
			'did not start serving'
		);
		const canaryFailure = settleOutcome(checkCanary(fixture, bindingFetch));
		await vi.advanceTimersByTimeAsync((DEFAULT_ATTEMPTS - 1) * DEFAULT_PAUSE_MS);
		const settled = await canaryFailure;
		expect(settled.ok).toBe(false);
		if (!settled.ok) {
			expect(settled.error).toBeInstanceOf(ReleaseError);
			expect((settled.error as Error).message).toContain('another Worker version');
		}
		expect(vi.getTimerCount()).toBe(0);
		await expect(
			smokePublic({ ...publicOptions, version: '' }, publicFetch as typeof fetch)
		).rejects.toThrow('RELEASE_VERSION');
	});

	it('resends mixed same-commit earlier answers mid-sequence in smokePublic and checkCanary', async () => {
		vi.useFakeTimers({ now: NOW });
		stagingApi(info);
		const seenSessionHeaders: string[] = [];
		const staleByKey = new Map<string, number>([
			['GET /llms.txt', 1],
			['POST /docs initialize', 2],
			['POST /docs tools/call:docs_search', 1],
			['POST /mcp tools/list', 1]
		]);
		const oldBodies: Array<() => boolean> = [];
		const mixedPublicFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const request = new Request(input, init);
			expect(new URL(request.url).origin).toBe(base);
			expect(request.headers.has('Authorization')).toBe(false);
			const path = new URL(request.url).pathname;
			const postMethod =
				request.method === 'POST' && !request.headers.has('Origin') ? await rpcMethod(request) : '';
			const key = `${request.method} ${path}${postMethod ? ` ${postMethod}` : ''}`;
			const session = request.headers.get('Mcp-Session-Id');
			if (session) seenSessionHeaders.push(session);
			const remaining = staleByKey.get(key) ?? 0;
			if (remaining > 0) {
				staleByKey.set(key, remaining - 1);
				const sameCommit = await workerCall(request, EARLIER);
				const headers = new Headers(sameCommit.headers);
				if (postMethod === 'initialize') headers.set('Mcp-Session-Id', 'old-version-session');
				const tracked = trackBody(
					new Response(sameCommit.body, { status: sameCommit.status, headers })
				);
				oldBodies.push(tracked.cancelled);
				return tracked.response;
			}
			return workerCall(request);
		});

		const smokeDone = settleOutcome(smokePublic(publicOptions, mixedPublicFetch as typeof fetch));
		await vi.advanceTimersByTimeAsync(5 * DEFAULT_PAUSE_MS);
		const smokeResult = await smokeDone;
		expect(smokeResult).toEqual({ ok: true, value: undefined });
		expect([...staleByKey.values()]).toEqual([0, 0, 0, 0]);
		expect(oldBodies).toHaveLength(5);
		expect(oldBodies.every((cancelled) => cancelled())).toBe(true);
		expect(seenSessionHeaders).not.toContain('old-version-session');
		expect(vi.getTimerCount()).toBe(0);

		const canaryStale = new Map<string, Array<'same-commit' | 'old-500'>>([
			['canary:initialize', ['same-commit']],
			['canary:tools/call:whoami', ['same-commit', 'old-500']],
			['canary:tools/call:buckets_list', ['old-500']],
			['canary:tools/call:usage_current', ['same-commit']]
		]);
		const canaryOldBodies: Array<() => boolean> = [];
		const mixedCanaryFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const request = new Request(input, init);
			expect(request.url).toBe('https://kofra-mcp.invalid/mcp');
			const auth = request.headers.get('Authorization');
			const actor = auth === `Bearer ${TOKEN}` ? 'canary' : 'rejected';
			const key = `${actor}:${await rpcMethod(request)}`;
			const next = canaryStale.get(key)?.shift();
			if (next === 'old-500') {
				const tracked = trackedResponse('stale worker failure', {
					status: 500,
					headers: { 'Kofra-MCP-Version': EARLIER }
				});
				canaryOldBodies.push(tracked.cancelled);
				return tracked.response;
			}
			if (next === 'same-commit') {
				const tracked = trackBody(await workerCall(request, EARLIER));
				canaryOldBodies.push(tracked.cancelled);
				return tracked.response;
			}
			return workerCall(request);
		});

		const canaryDone = settleOutcome(checkCanary(fixture, mixedCanaryFetch));
		await vi.advanceTimersByTimeAsync(5 * DEFAULT_PAUSE_MS);
		const canaryResult = await canaryDone;
		expect(canaryResult).toEqual({ ok: true, value: undefined });
		expect([...canaryStale.values()].every((queue) => queue.length === 0)).toBe(true);
		expect(canaryOldBodies).toHaveLength(5);
		expect(canaryOldBodies.every((cancelled) => cancelled())).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('exhausts retries in smokePublic when a post-readiness MCP route stays on an earlier same-commit version', async () => {
		vi.useFakeTimers({ now: NOW });
		stagingApi(info);
		let docsInitCalls = 0;
		const cancelledBodies: Array<() => boolean> = [];
		const stuckDocsFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const request = new Request(input, init);
			const path = new URL(request.url).pathname;
			const isDocsInit =
				request.method === 'POST' &&
				path === '/docs' &&
				!request.headers.has('Origin') &&
				(await rpcMethod(request)) === 'initialize';
			if (isDocsInit) {
				docsInitCalls++;
				const tracked = trackBody(await workerCall(request, EARLIER));
				cancelledBodies.push(tracked.cancelled);
				return tracked.response;
			}
			return workerCall(request);
		});

		const outcome = settleOutcome(smokePublic(publicOptions, stuckDocsFetch as typeof fetch));
		await vi.advanceTimersByTimeAsync((DEFAULT_ATTEMPTS - 1) * DEFAULT_PAUSE_MS - 1);
		expect(docsInitCalls).toBe(DEFAULT_ATTEMPTS - 1);
		await vi.advanceTimersByTimeAsync(1);
		const result = await outcome;
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toBeInstanceOf(ReleaseError);
			expect((result.error as Error).message).toBe('A response came from another Worker version');
		}
		expect(docsInitCalls).toBe(DEFAULT_ATTEMPTS);
		expect(cancelledBodies).toHaveLength(DEFAULT_ATTEMPTS);
		expect(cancelledBodies.every((cancelled) => cancelled())).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('never counts a passing earlier version response when the intended version fails', async () => {
		vi.useFakeTimers({ now: NOW });
		stagingApi(info);
		let mcpToolsCalls = 0;
		let intendedErrorBodyCancelled: (() => boolean) | undefined;
		const smokeTransport = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const request = new Request(input, init);
			const path = new URL(request.url).pathname;
			if (path === '/mcp' && (await rpcMethod(request)) === 'tools/list') {
				mcpToolsCalls++;
				if (mcpToolsCalls === 1) return workerCall(request, EARLIER);
				const tracked = trackedResponse('internal failure', {
					status: 500,
					headers: {
						'Kofra-MCP-Version': VERSION,
						'Kofra-Request-Id': REQUEST_ID
					}
				});
				intendedErrorBodyCancelled = tracked.cancelled;
				return tracked.response;
			}
			return workerCall(request);
		});

		const smokeOutcome = settleOutcome(smokePublic(publicOptions, smokeTransport as typeof fetch));
		await vi.advanceTimersByTimeAsync(DEFAULT_PAUSE_MS);
		const smokeResult = await smokeOutcome;
		expect(smokeResult.ok).toBe(false);
		if (!smokeResult.ok) {
			expect(smokeResult.error).toBeInstanceOf(ReleaseError);
			expect((smokeResult.error as Error).message).toBe('/mcp tools/list returned HTTP 500');
		}
		expect(mcpToolsCalls).toBe(2);
		expect(intendedErrorBodyCancelled?.()).toBe(true);
		expect(vi.getTimerCount()).toBe(0);

		let whoamiCalls = 0;
		let canaryErrorBodyCancelled: (() => boolean) | undefined;
		const canaryTransport = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const request = new Request(input, init);
			const isCanaryWhoami =
				request.headers.get('Authorization') === `Bearer ${TOKEN}` &&
				(await rpcMethod(request)) === 'tools/call:whoami';
			if (isCanaryWhoami) {
				whoamiCalls++;
				if (whoamiCalls === 1) return workerCall(request, EARLIER);
				const tracked = trackedResponse('intended canary failure', {
					status: 500,
					headers: {
						'Kofra-MCP-Version': VERSION,
						'Kofra-Request-Id': REQUEST_ID
					}
				});
				canaryErrorBodyCancelled = tracked.cancelled;
				return tracked.response;
			}
			return workerCall(request);
		});

		const canaryOutcome = settleOutcome(checkCanary(fixture, canaryTransport));
		await vi.advanceTimersByTimeAsync(DEFAULT_PAUSE_MS);
		const canaryResult = await canaryOutcome;
		expect(canaryResult.ok).toBe(false);
		if (!canaryResult.ok) {
			expect(canaryResult.error).toBeInstanceOf(ReleaseError);
			expect((canaryResult.error as Error).message).toBe('/mcp tools/call returned HTTP 500');
		}
		expect(whoamiCalls).toBe(2);
		expect(canaryErrorBodyCancelled?.()).toBe(true);
		expect(vi.getTimerCount()).toBe(0);

		let semanticWhoamiCalls = 0;
		const semanticTransport = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const request = new Request(input, init);
			const isCanaryWhoami =
				request.headers.get('Authorization') === `Bearer ${TOKEN}` &&
				(await rpcMethod(request)) === 'tools/call:whoami';
			if (isCanaryWhoami) {
				semanticWhoamiCalls++;
				if (semanticWhoamiCalls === 1) {
					stagingApi(info);
					return workerCall(request, EARLIER);
				}
				stagingApi({ ...info, workspace_id: 'ws_other' });
			}
			return workerCall(request);
		});
		const semanticOutcome = settleOutcome(checkCanary(fixture, semanticTransport));
		await vi.advanceTimersByTimeAsync(DEFAULT_PAUSE_MS);
		const semanticResult = await semanticOutcome;
		expect(semanticResult.ok).toBe(false);
		if (!semanticResult.ok) {
			expect(semanticResult.error).toBeInstanceOf(ReleaseError);
			expect((semanticResult.error as Error).message).toBe(
				'The canary token belongs to another workspace'
			);
		}
		expect(semanticWhoamiCalls).toBe(2);
		expect(vi.getTimerCount()).toBe(0);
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

describe('versioned fetch', () => {
	it('rejects invalid release versions and retry budgets before sending any request', () => {
		const transport = vi.fn();
		for (const bad of [
			{ version: '', settle: undefined },
			{ version: 'latest', settle: undefined },
			{ version: VERSION, settle: { attempts: 0 } },
			{ version: VERSION, settle: { attempts: -1 } },
			{ version: VERSION, settle: { attempts: 1.5 } },
			{ version: VERSION, settle: { attempts: Number.NaN } },
			{ version: VERSION, settle: { attempts: Number.POSITIVE_INFINITY } },
			{ version: VERSION, settle: { pauseMs: -1 } },
			{ version: VERSION, settle: { pauseMs: 0.5 } },
			{ version: VERSION, settle: { pauseMs: MAX_TIMER_MS + 1 } },
			{ version: VERSION, settle: { pauseMs: 4_294_967_296 } },
			{ version: VERSION, settle: { pauseMs: Number.NaN } },
			{ version: VERSION, settle: { pauseMs: Number.POSITIVE_INFINITY } },
			{ version: VERSION, settle: { timeoutMs: 0 } },
			{ version: VERSION, settle: { timeoutMs: -5 } },
			{ version: VERSION, settle: { timeoutMs: 0.5 } },
			{ version: VERSION, settle: { timeoutMs: MAX_TIMER_MS + 1 } },
			{ version: VERSION, settle: { timeoutMs: 4_294_967_296 } },
			{ version: VERSION, settle: { timeoutMs: Number.NaN } },
			{ version: VERSION, settle: { timeoutMs: Number.POSITIVE_INFINITY } }
		]) {
			expect(() => versionedFetch(transport, bad.version, bad.settle)).toThrow(ReleaseError);
		}
		expect(transport).not.toHaveBeenCalled();
	});

	it('accepts Node-safe timer boundaries, applies the default timeout and overrides caller signals per attempt', async () => {
		vi.useFakeTimers({ now: NOW });
		const warnings: Error[] = [];
		const onWarning = (warning: Error) => {
			warnings.push(warning);
		};
		process.on('warning', onWarning);
		const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');

		try {
			const caller = new AbortController();
			caller.abort();
			const defaultSignals: Array<AbortSignal | null | undefined> = [];
			let defaultCalls = 0;
			const defaultTransport = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
				defaultCalls++;
				defaultSignals.push(init?.signal);
				return new Response(defaultCalls === 1 ? 'old' : 'intended', {
					status: 200,
					headers: {
						'Kofra-MCP-Version': defaultCalls === 1 ? EARLIER : VERSION,
						'Kofra-Request-Id': REQUEST_ID
					}
				});
			});
			const defaultOutcome = settleOutcome(
				versionedFetch(defaultTransport, VERSION)('https://mcp.kofra.app/llms.txt', {
					signal: caller.signal
				})
			);
			await vi.advanceTimersByTimeAsync(DEFAULT_PAUSE_MS);
			const defaultResult = await defaultOutcome;
			expect(defaultResult.ok).toBe(true);
			expect(defaultCalls).toBe(2);
			expect(timeoutSpy.mock.calls).toEqual([[DEFAULT_TIMEOUT_MS], [DEFAULT_TIMEOUT_MS]]);
			expect(defaultSignals.every((signal) => signal instanceof AbortSignal)).toBe(true);
			expect(defaultSignals.every((signal) => signal !== caller.signal && !signal?.aborted)).toBe(
				true
			);
			expect(new Set(defaultSignals).size).toBe(2);

			timeoutSpy.mockClear();
			let minCalls = 0;
			const minTransport = vi.fn(async () => {
				minCalls++;
				return new Response('ok', {
					status: 200,
					headers: {
						'Kofra-MCP-Version': minCalls === 1 ? EARLIER : VERSION,
						'Kofra-Request-Id': REQUEST_ID
					}
				});
			});
			const minOutcome = settleOutcome(
				versionedFetch(minTransport, VERSION, { attempts: 2, pauseMs: 0, timeoutMs: 1 })(
					'https://mcp.kofra.app/llms.txt'
				)
			);
			await vi.advanceTimersByTimeAsync(0);
			expect((await minOutcome).ok).toBe(true);
			expect(minCalls).toBe(2);
			expect(timeoutSpy.mock.calls).toEqual([[1], [1]]);

			timeoutSpy.mockClear();
			let maxCalls = 0;
			const maxTransport = vi.fn(async () => {
				maxCalls++;
				return new Response('ok', {
					status: 200,
					headers: {
						'Kofra-MCP-Version': maxCalls === 1 ? EARLIER : VERSION,
						'Kofra-Request-Id': REQUEST_ID
					}
				});
			});
			const maxOutcome = settleOutcome(
				versionedFetch(maxTransport, VERSION, {
					attempts: 2,
					pauseMs: MAX_TIMER_MS,
					timeoutMs: MAX_TIMER_MS
				})('https://mcp.kofra.app/llms.txt')
			);
			await vi.advanceTimersByTimeAsync(MAX_TIMER_MS - 1);
			expect(maxCalls).toBe(1);
			await vi.advanceTimersByTimeAsync(1);
			expect((await maxOutcome).ok).toBe(true);
			expect(maxCalls).toBe(2);
			expect(timeoutSpy.mock.calls).toEqual([[MAX_TIMER_MS], [MAX_TIMER_MS]]);
			expect(vi.getTimerCount()).toBe(0);
			expect(warnings.filter((warning) => warning.name === 'TimeoutOverflowWarning')).toEqual([]);
		} finally {
			process.off('warning', onWarning);
		}
	});

	it('preserves terminal ReleaseErrors when body cleanup errors or never settles', async () => {
		vi.useFakeTimers({ now: NOW });
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason);
		};
		process.on('unhandledRejection', onUnhandled);

		try {
			const intendedHeaders = { 'Kofra-MCP-Version': VERSION, 'Kofra-Request-Id': REQUEST_ID };

			const erroredHttpTransport = vi.fn(async () =>
				erroredResponse({ status: 500, headers: intendedHeaders })
			);
			const erroredHttpResult = await settleOutcome(
				mcpClient(base, '/mcp', versionedFetch(erroredHttpTransport, VERSION)).connect()
			);
			expect(erroredHttpResult.ok).toBe(false);
			if (!erroredHttpResult.ok) {
				expect(erroredHttpResult.error).toBeInstanceOf(ReleaseError);
				expect((erroredHttpResult.error as Error).message).toBe(
					'/mcp initialize returned HTTP 500'
				);
			}
			expect(erroredHttpTransport).toHaveBeenCalledTimes(1);
			expect(vi.getTimerCount()).toBe(0);

			const stuckHttp = stuckCancelResponse({ status: 500, headers: intendedHeaders });
			const stuckHttpTransport = vi.fn(async () => stuckHttp.response);
			const stuckHttpResult = await settleOutcome(
				mcpClient(base, '/mcp', versionedFetch(stuckHttpTransport, VERSION)).connect()
			);
			expect(stuckHttpResult.ok).toBe(false);
			if (!stuckHttpResult.ok) {
				expect(stuckHttpResult.error).toBeInstanceOf(ReleaseError);
				expect((stuckHttpResult.error as Error).message).toBe('/mcp initialize returned HTTP 500');
			}
			expect(stuckHttp.cancelCalled()).toBe(true);
			expect(stuckHttpTransport).toHaveBeenCalledTimes(1);
			expect(vi.getTimerCount()).toBe(0);

			const secret = btoa('x'.repeat(32));
			const trigger = await checkerTrigger(await checkerKey(secret));
			const canaryErroredTransport = vi.fn(async () =>
				erroredResponse({ status: 500, headers: intendedHeaders })
			);
			const canaryReply = await checker.fetch(
				new Request('https://checker.example.workers.dev/check', {
					method: 'POST',
					headers: { [TRIGGER_HEADER]: trigger }
				}),
				{
					CHECKER_KEY: secret,
					CHECKER_EXPIRES_AT: NOW + 60_000,
					MCP_CANARY_TOKEN: TOKEN,
					MCP_CANARY_WORKSPACE: WORKSPACE,
					RELEASE_VERSION: VERSION,
					RELEASE_WORKER: { fetch: canaryErroredTransport }
				}
			);
			expect(canaryReply.status).toBe(500);
			expect(await canaryReply.text()).toBe('/mcp initialize returned HTTP 500');
			expect(canaryErroredTransport).toHaveBeenCalledTimes(1);

			const missingIdErroredTransport = vi.fn(async () =>
				erroredResponse({ status: 200, headers: { 'Kofra-MCP-Version': VERSION } })
			);
			const missingIdErroredResult = await settleOutcome(
				versionedFetch(missingIdErroredTransport, VERSION)('https://mcp.kofra.app/mcp')
			);
			expect(missingIdErroredResult.ok).toBe(false);
			if (!missingIdErroredResult.ok) {
				expect(missingIdErroredResult.error).toBeInstanceOf(ReleaseError);
				expect((missingIdErroredResult.error as Error).message).toBe(
					'A release response had no valid Kofra-Request-Id'
				);
			}
			expect(missingIdErroredTransport).toHaveBeenCalledTimes(1);
			expect(vi.getTimerCount()).toBe(0);

			const missingIdStuck = stuckCancelResponse({
				status: 200,
				headers: { 'Kofra-MCP-Version': VERSION }
			});
			const missingIdStuckTransport = vi.fn(async () => missingIdStuck.response);
			const missingIdStuckResult = await settleOutcome(
				versionedFetch(missingIdStuckTransport, VERSION)('https://mcp.kofra.app/mcp')
			);
			expect(missingIdStuckResult.ok).toBe(false);
			if (!missingIdStuckResult.ok) {
				expect(missingIdStuckResult.error).toBeInstanceOf(ReleaseError);
				expect((missingIdStuckResult.error as Error).message).toBe(
					'A release response had no valid Kofra-Request-Id'
				);
			}
			expect(missingIdStuck.cancelCalled()).toBe(true);
			expect(missingIdStuckTransport).toHaveBeenCalledTimes(1);
			expect(vi.getTimerCount()).toBe(0);

			const exhaustedStuck = stuckCancelResponse({
				status: 200,
				headers: { 'Kofra-MCP-Version': EARLIER, 'Kofra-Request-Id': REQUEST_ID }
			});
			let exhaustedCalls = 0;
			const exhaustedErroredThenStuck = vi.fn(async () => {
				exhaustedCalls++;
				return exhaustedCalls === 1
					? erroredResponse({
							status: 200,
							headers: { 'Kofra-MCP-Version': EARLIER, 'Kofra-Request-Id': REQUEST_ID }
						})
					: exhaustedStuck.response;
			});
			const exhaustedOutcomeA = settleOutcome(
				versionedFetch(exhaustedErroredThenStuck, VERSION, {
					attempts: 2,
					pauseMs: DEFAULT_PAUSE_MS
				})('https://mcp.kofra.app/mcp')
			);
			await vi.advanceTimersByTimeAsync(DEFAULT_PAUSE_MS);
			const exhaustedResultA = await exhaustedOutcomeA;
			expect(exhaustedResultA.ok).toBe(false);
			if (!exhaustedResultA.ok) {
				expect(exhaustedResultA.error).toBeInstanceOf(ReleaseError);
				expect((exhaustedResultA.error as Error).message).toBe(
					'A response came from another Worker version'
				);
			}
			expect(exhaustedStuck.cancelCalled()).toBe(true);
			expect(exhaustedCalls).toBe(2);
			expect(vi.getTimerCount()).toBe(0);

			const firstStuck = stuckCancelResponse({
				status: 200,
				headers: { 'Kofra-MCP-Version': EARLIER, 'Kofra-Request-Id': REQUEST_ID }
			});
			let reversedCalls = 0;
			const exhaustedStuckThenErrored = vi.fn(async () => {
				reversedCalls++;
				return reversedCalls === 1
					? firstStuck.response
					: erroredResponse({
							status: 200,
							headers: { 'Kofra-MCP-Version': EARLIER, 'Kofra-Request-Id': REQUEST_ID }
						});
			});
			const exhaustedOutcomeB = settleOutcome(
				versionedFetch(exhaustedStuckThenErrored, VERSION, {
					attempts: 2,
					pauseMs: DEFAULT_PAUSE_MS
				})('https://mcp.kofra.app/mcp')
			);
			await vi.advanceTimersByTimeAsync(DEFAULT_PAUSE_MS);
			const exhaustedResultB = await exhaustedOutcomeB;
			expect(exhaustedResultB.ok).toBe(false);
			if (!exhaustedResultB.ok) {
				expect(exhaustedResultB.error).toBeInstanceOf(ReleaseError);
				expect((exhaustedResultB.error as Error).message).toBe(
					'A response came from another Worker version'
				);
			}
			expect(firstStuck.cancelCalled()).toBe(true);
			expect(reversedCalls).toBe(2);
			expect(vi.getTimerCount()).toBe(0);

			await Promise.resolve();
			await Promise.resolve();
			expect(unhandled).toEqual([]);
		} finally {
			process.off('unhandledRejection', onUnhandled);
		}
	});

	it('retries old same-commit and error responses on deterministic delays with a fresh signal per attempt', async () => {
		vi.useFakeTimers({ now: NOW });
		const signals: Array<AbortSignal | null | undefined> = [];
		const cancelled: Array<() => boolean> = [];
		const replies = [
			trackedResponse('old same-commit ok', {
				status: 200,
				headers: { 'Kofra-MCP-Version': EARLIER, 'Kofra-Request-Id': REQUEST_ID }
			}),
			trackedResponse('old edge 500 without version', { status: 500 }),
			trackedResponse('intended first reply', {
				status: 200,
				headers: { 'Kofra-MCP-Version': VERSION, 'Kofra-Request-Id': REQUEST_ID }
			}),
			trackedResponse('old second request reply', {
				status: 200,
				headers: { 'Kofra-MCP-Version': EARLIER, 'Kofra-Request-Id': REQUEST_ID }
			}),
			trackedResponse('intended second reply', {
				status: 200,
				headers: { 'Kofra-MCP-Version': VERSION, 'Kofra-Request-Id': REQUEST_ID }
			})
		];
		const transport = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
			signals.push(init?.signal);
			const next = replies.shift();
			if (!next) throw new Error('Unexpected extra attempt');
			cancelled.push(next.cancelled);
			return next.response;
		});

		const edge = versionedFetch(transport, VERSION, { attempts: 3, pauseMs: DEFAULT_PAUSE_MS });
		const first = settleOutcome(edge('https://mcp.kofra.app/llms.txt'));
		await vi.advanceTimersByTimeAsync(DEFAULT_PAUSE_MS - 1);
		expect(transport).toHaveBeenCalledTimes(1);
		expect(cancelled[0]?.()).toBe(true);
		await vi.advanceTimersByTimeAsync(1);
		expect(transport).toHaveBeenCalledTimes(2);
		expect(cancelled[1]?.()).toBe(true);
		await vi.advanceTimersByTimeAsync(DEFAULT_PAUSE_MS);
		const firstResult = await first;
		expect(firstResult.ok).toBe(true);
		if (firstResult.ok) expect(await firstResult.value.text()).toBe('intended first reply');
		expect(transport).toHaveBeenCalledTimes(3);
		expect(vi.getTimerCount()).toBe(0);

		const second = settleOutcome(edge('https://mcp.kofra.app/docs'));
		await vi.advanceTimersByTimeAsync(DEFAULT_PAUSE_MS);
		const secondResult = await second;
		expect(secondResult.ok).toBe(true);
		if (secondResult.ok) expect(await secondResult.value.text()).toBe('intended second reply');
		expect(cancelled[3]?.()).toBe(true);
		expect(transport).toHaveBeenCalledTimes(5);
		expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true);
		expect(new Set(signals).size).toBe(5);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('exhausts default attempts on same-commit earlier responses without pausing after the last attempt', async () => {
		vi.useFakeTimers({ now: NOW });
		const cancelled: Array<() => boolean> = [];
		const transport = vi.fn(async () => {
			const next = trackedResponse('same-commit earlier answer', {
				status: 200,
				headers: { 'Kofra-MCP-Version': EARLIER, 'Kofra-Request-Id': REQUEST_ID }
			});
			cancelled.push(next.cancelled);
			return next.response;
		});

		const edge = versionedFetch(transport, VERSION);
		const outcome = settleOutcome(edge('https://mcp.kofra.app/mcp'));
		await vi.advanceTimersByTimeAsync((DEFAULT_ATTEMPTS - 1) * DEFAULT_PAUSE_MS - 1);
		expect(transport).toHaveBeenCalledTimes(DEFAULT_ATTEMPTS - 1);
		await vi.advanceTimersByTimeAsync(1);
		const result = await outcome;
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toBeInstanceOf(ReleaseError);
			expect((result.error as Error).message).toBe('A response came from another Worker version');
		}
		expect(transport).toHaveBeenCalledTimes(DEFAULT_ATTEMPTS);
		expect(cancelled).toHaveLength(DEFAULT_ATTEMPTS);
		expect(cancelled.every((wasCancelled) => wasCancelled())).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('fails immediately without retrying on intended-version errors, missing request IDs or transport throws', async () => {
		vi.useFakeTimers({ now: NOW });

		const missingIdCancelled: Array<() => boolean> = [];
		const missingIdTransport = vi.fn(async () => {
			const next =
				missingIdCancelled.length === 0
					? trackedResponse('old valid', {
							status: 200,
							headers: { 'Kofra-MCP-Version': EARLIER, 'Kofra-Request-Id': REQUEST_ID }
						})
					: trackedResponse('intended without id', {
							status: 200,
							headers: { 'Kofra-MCP-Version': VERSION }
						});
			missingIdCancelled.push(next.cancelled);
			return next.response;
		});
		const missingIdOutcome = settleOutcome(
			versionedFetch(missingIdTransport, VERSION)('https://mcp.kofra.app/mcp')
		);
		await vi.advanceTimersByTimeAsync(DEFAULT_PAUSE_MS);
		const missingIdResult = await missingIdOutcome;
		expect(missingIdResult.ok).toBe(false);
		if (!missingIdResult.ok) {
			expect(missingIdResult.error).toBeInstanceOf(ReleaseError);
			expect((missingIdResult.error as Error).message).toBe(
				'A release response had no valid Kofra-Request-Id'
			);
		}
		expect(missingIdTransport).toHaveBeenCalledTimes(2);
		expect(missingIdCancelled.every((wasCancelled) => wasCancelled())).toBe(true);
		expect(vi.getTimerCount()).toBe(0);

		const intended500Cancelled: Array<() => boolean> = [];
		const intended500Transport = vi.fn(async () => {
			const next =
				intended500Cancelled.length === 0
					? trackedResponse('old ok', {
							status: 200,
							headers: { 'Kofra-MCP-Version': EARLIER, 'Kofra-Request-Id': REQUEST_ID }
						})
					: trackedResponse('intended error', {
							status: 500,
							headers: { 'Kofra-MCP-Version': VERSION, 'Kofra-Request-Id': REQUEST_ID }
						});
			intended500Cancelled.push(next.cancelled);
			return next.response;
		});
		const intended500Outcome = settleOutcome(
			versionedFetch(intended500Transport, VERSION)('https://mcp.kofra.app/mcp')
		);
		await vi.advanceTimersByTimeAsync(DEFAULT_PAUSE_MS);
		const intended500Result = await intended500Outcome;
		expect(intended500Result.ok).toBe(true);
		if (intended500Result.ok) {
			expect(intended500Result.value.status).toBe(500);
			expect(await intended500Result.value.text()).toBe('intended error');
		}
		expect(intended500Transport).toHaveBeenCalledTimes(2);
		expect(intended500Cancelled[0]?.()).toBe(true);
		expect(vi.getTimerCount()).toBe(0);

		let timeoutCalls = 0;
		const timeoutTransport = vi.fn(async () => {
			timeoutCalls++;
			if (timeoutCalls === 1) {
				return new Response('old ok', {
					status: 200,
					headers: { 'Kofra-MCP-Version': EARLIER, 'Kofra-Request-Id': REQUEST_ID }
				});
			}
			throw new DOMException('attempt timed out', 'TimeoutError');
		});
		const timeoutOutcome = settleOutcome(
			versionedFetch(timeoutTransport, VERSION)('https://mcp.kofra.app/mcp')
		);
		await vi.advanceTimersByTimeAsync(DEFAULT_PAUSE_MS);
		const timeoutResult = await timeoutOutcome;
		expect(timeoutResult.ok).toBe(false);
		if (!timeoutResult.ok) expect((timeoutResult.error as Error).name).toBe('TimeoutError');
		expect(timeoutTransport).toHaveBeenCalledTimes(2);
		expect(vi.getTimerCount()).toBe(0);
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
		['mixed-intended-error', 'no signed success proof: /mcp tools/call returned HTTP 500'],
		[
			'mixed-missing-request-id',
			'no signed success proof: A release response had no valid Kofra-Request-Id'
		],
		['binding-error', 'no signed success proof: The release checks failed unexpectedly'],
		['noisy-reason', 'no signed success proof: first ::warning::injected x'],
		['wrong-proof-version', 'no signed success proof'],
		['unsigned', 'no signed success proof'],
		['upload-uncertain', 'upload interrupted'],
		['trigger-timeout', 'Private canary invocation timed out']
	])('deletes the checker and reads back its absence after %s', async (scenario, expectedError) => {
		const usesFakeRetryClock =
			scenario === 'wrong-version' ||
			scenario === 'mixed-intended-error' ||
			scenario === 'mixed-missing-request-id';
		if (usesFakeRetryClock) vi.useFakeTimers({ now: NOW });
		stagingApi(info);
		let bindings: Record<string, unknown> = {};
		let uploaded = false;
		let mixedWhoamiCalls = 0;
		const firstStaleServed = Promise.withResolvers<void>();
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
				metadata.bindings.map(({ name: bindingName, text }: { name: string; text?: string }) => [
					bindingName,
					text
				])
			);
			uploaded = true;
			if (scenario === 'upload-uncertain') throw new Error('upload interrupted');
		});
		const mixedReleaseFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const request = new Request(input, init);
			const isCanaryWhoami =
				request.headers.get('Authorization') === `Bearer ${TOKEN}` &&
				(await rpcMethod(request)) === 'tools/call:whoami';
			if (isCanaryWhoami) {
				mixedWhoamiCalls++;
				if (mixedWhoamiCalls === 1) {
					const response = await workerCall(request, EARLIER);
					firstStaleServed.resolve();
					return response;
				}
				if (scenario === 'mixed-missing-request-id') {
					return new Response('{}', {
						status: 200,
						headers: { 'Kofra-MCP-Version': VERSION }
					});
				}
				return new Response('intended worker error', {
					status: 500,
					headers: { 'Kofra-MCP-Version': VERSION, 'Kofra-Request-Id': REQUEST_ID }
				});
			}
			return workerCall(request);
		});
		const wrongVersionFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const response = await bindingFetch(input, init);
			firstStaleServed.resolve();
			return response;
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
					: scenario === 'mixed-intended-error' || scenario === 'mixed-missing-request-id'
						? { fetch: mixedReleaseFetch }
						: scenario === 'wrong-version'
							? { fetch: wrongVersionFetch }
							: { fetch: bindingFetch };
			return checker.fetch(request, { ...bindings, RELEASE_WORKER: release });
		});
		if (scenario === 'wrong-version') bindingFetch.mockClear();
		const outcome = settleOutcome(
			runChecker({
				...fixture,
				account,
				name,
				api,
				worker: 'release-target',
				compatibility_date: '2026-11-19',
				fetch: fetchTrigger as typeof fetch,
				waitMs: 0
			})
		);
		if (scenario === 'wrong-version') {
			await firstStaleServed.promise;
			await vi.advanceTimersByTimeAsync((DEFAULT_ATTEMPTS - 1) * DEFAULT_PAUSE_MS - 1);
			expect(bindingFetch).toHaveBeenCalledTimes(DEFAULT_ATTEMPTS - 1);
			await vi.advanceTimersByTimeAsync(1);
		} else if (scenario === 'mixed-intended-error' || scenario === 'mixed-missing-request-id') {
			await firstStaleServed.promise;
			await vi.advanceTimersByTimeAsync(DEFAULT_PAUSE_MS);
		}
		const settled = await outcome;
		if (expectedError) {
			expect(settled.ok).toBe(false);
			if (!settled.ok) expect((settled.error as Error).message).toContain(expectedError);
		} else {
			expect(settled).toEqual({ ok: true, value: undefined });
		}
		const message = settled.ok ? '' : (settled.error as Error).message;
		expect(message).toMatch(/^[\x20-\x7e]*$/);
		expect(message).not.toContain(TOKEN);
		expect(message.length).toBeLessThanOrEqual(260);
		if (scenario === 'wrong-version') {
			expect(bindingFetch).toHaveBeenCalledTimes(DEFAULT_ATTEMPTS);
			expect(vi.getTimerCount()).toBe(0);
		}
		if (scenario === 'mixed-intended-error' || scenario === 'mixed-missing-request-id') {
			expect(mixedWhoamiCalls).toBe(2);
			expect(vi.getTimerCount()).toBe(0);
		}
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
