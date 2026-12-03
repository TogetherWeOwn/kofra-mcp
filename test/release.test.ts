import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	parseJsonc,
	releaseConfig,
	releaseSettings,
	smoke
} from '../tools/release/mcp-release.mjs';
import { call } from './helpers';

const HOST = 'mcp-staging.kofra.app';
const TOKEN = 'release-canary-token-0123456789abcdef';
const WORKSPACE = 'ws_fixture';
const FUTURE = new Date(Date.now() + 60 * 86_400_000).toISOString();

afterEach(() => vi.unstubAllGlobals());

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
		KOFRA_API_ORIGIN: 'https://api-staging.kofra.app'
	});
}

const env = {
	TARGET: 'staging',
	MCP_HOST: HOST,
	MCP_CANARY_TOKEN: TOKEN,
	MCP_CANARY_WORKSPACE: WORKSPACE,
	SMOKE_WAIT_MS: '0'
};

const info = {
	id: 'tok_01jd3p5d9v1n6z8r0t2v4x6y8a',
	workspace_id: WORKSPACE,
	scopes: ['usage:read', 'buckets:read'],
	buckets: [],
	allowed_ips: [],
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

	it('requires the canary settings', async () => {
		stagingApi(info);
		await expect(smoke({ ...env, MCP_CANARY_TOKEN: '' }, edge as typeof fetch)).rejects.toThrow(
			'MCP_CANARY_TOKEN'
		);
	});
});
