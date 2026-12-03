import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	parseJsonc,
	releaseConfig,
	releaseSettings,
	deployedVersion,
	readMcpReply,
	routeMatchesHost,
	smoke
} from '../tools/release/mcp-release.mjs';
import { call } from './helpers';

const HOST = 'mcp-staging.kofra.app';
const TOKEN = 'release-canary-token-0123456789abcdef';
const WORKSPACE = 'ws_fixture';
const FUTURE = new Date(Date.now() + 60 * 86_400_000).toISOString();
const VERSION = '0f6a2b4c-1d3e-4f50-8a9b-0c1d2e3f4a5b';
let served = VERSION;

afterEach(() => {
	vi.unstubAllGlobals();
	served = VERSION;
});

/** The staging API as the canary sees it: a read-only token on an empty fixture. */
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
			if (target.pathname === '/v1/usage/days')
				return Response.json({ data: [], next_cursor: null });
			return Response.json({ status: 403, code: 'insufficient_scope' }, { status: 403 });
		})
	);
	return seen;
}

/** Serves the release hostname from the in-process Worker with the staging settings. */
async function edge(input: string | URL | Request, init?: RequestInit) {
	const url = new URL(input instanceof Request ? input.url : input);
	expect(url.origin).toBe(`https://${HOST}`);
	return call(new Request(url, init), undefined, {
		KOFRA_API_ORIGIN: 'https://api-staging.kofra.app',
		CF_VERSION_METADATA: { id: served }
	});
}

const env = {
	TARGET: 'staging',
	MCP_HOST: HOST,
	MCP_CANARY_TOKEN: TOKEN,
	MCP_CANARY_WORKSPACE: WORKSPACE,
	SMOKE_WAIT_MS: '0',
	RELEASE_VERSION: VERSION
};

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
		expect(releaseSettings({ TARGET: 'staging', MCP_HOST: HOST })).toMatchObject({
			worker: 'kofra-mcp-docs-staging',
			api: 'https://api-staging.kofra.app'
		});
		for (const settings of [
			{ TARGET: 'staging', MCP_HOST: 'mcp.kofra.app' },
			{ TARGET: 'production', MCP_HOST: HOST },
			{ TARGET: 'staging', MCP_HOST: 'mcp.example.com' },
			{ TARGET: 'staging', MCP_HOST: 'kofra.app' },
			{ TARGET: 'preview', MCP_HOST: HOST },
			{ TARGET: 'staging' }
		]) {
			expect(() => releaseSettings(settings)).toThrow();
		}
	});

	it('uploads the CI bundle unchanged with no workers.dev route', () => {
		const source = parseJsonc(readFileSync('wrangler.jsonc', 'utf8'));
		const files = ['index.js', `${'a'.repeat(40)}-content.json`, 'index.js.map', 'README.md'];
		const config = releaseConfig(source, releaseSettings(env), files);
		expect(config).toMatchObject({
			name: 'kofra-mcp-docs-staging',
			main: 'index.js',
			no_bundle: true,
			workers_dev: false,
			preview_urls: false,
			vars: { KOFRA_API_ORIGIN: 'https://api-staging.kofra.app' },
			version_metadata: { binding: 'CF_VERSION_METADATA' },
			compatibility_date: source.compatibility_date,
			compatibility_flags: source.compatibility_flags
		});
		expect(config).not.toHaveProperty('routes');
		expect(() => releaseConfig(source, releaseSettings(env), ['index.js'])).toThrow();
	});
});

describe('release smoke', () => {
	it('passes against the Worker with a read-only fixture token', async () => {
		const seen = stagingApi(info);
		await smoke(env, edge as typeof fetch);
		expect(seen.every((url) => url.startsWith('https://api-staging.kofra.app/'))).toBe(true);
		expect(seen).toContain('https://api-staging.kofra.app/v1/tokens/verify');
	});

	it('fails for a token of another workspace, a wider scope or a near expiry', async () => {
		for (const [bad, reason] of [
			[{ ...info, workspace_id: 'ws_member' }, 'another workspace'],
			[{ ...info, scopes: ['buckets:read', 'usage:read', 'keys:write'] }, 'not read-only'],
			[{ ...info, expires_at: new Date(Date.now() + 3 * 86_400_000).toISOString() }, 'rotate']
		] as const) {
			stagingApi(bad);
			await expect(smoke(env, edge as typeof fetch)).rejects.toThrow(reason);
		}
	});

	it('fails while another Worker version answers', async () => {
		stagingApi(info);
		served = '11111111-2222-4333-8444-555555555555';
		await expect(smoke(env, edge as typeof fetch)).rejects.toThrow('did not start serving');
		await expect(smoke({ ...env, RELEASE_VERSION: '' }, edge as typeof fetch)).rejects.toThrow(
			'RELEASE_VERSION'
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
		await expect(smoke(env, edge as typeof fetch)).rejects.toThrow('unauthenticated');
	});

	it('fails for a bucket-restricted token', async () => {
		stagingApi({ ...info, buckets: ['other'] });
		await expect(smoke(env, edge as typeof fetch)).rejects.toThrow('restricted');
	});

	it('requires the canary settings', async () => {
		stagingApi(info);
		await expect(smoke({ ...env, MCP_CANARY_TOKEN: '' }, edge as typeof fetch)).rejects.toThrow(
			'MCP_CANARY_TOKEN'
		);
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
});

describe('MCP reply reader', () => {
	const sse = (chunks: string[]) =>
		new Response(
			new ReadableStream({
				start(controller) {
					for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
					// Left open: the reader must stop at the matching reply.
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
