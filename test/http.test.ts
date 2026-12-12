import { describe, expect, it, vi } from 'vitest';
import { content } from '../src/content';
import { handler, ROBOTS_HEADER_VALUE } from '../src/app';
import { writeRequestLog } from '../src/observability';
import { BASE, call, connect } from './helpers';

const INIT = JSON.stringify({
	jsonrpc: '2.0',
	id: 1,
	method: 'initialize',
	params: {
		protocolVersion: '2025-06-18',
		capabilities: {},
		clientInfo: { name: 'raw', version: '0' }
	}
});
const MCP_HEADERS = {
	'Content-Type': 'application/json',
	Accept: 'application/json, text/event-stream'
};

// Attributes the Workers runtime records on the ingress span from the request.
const INGRESS_ATTRIBUTES = [
	'url.query',
	'server.address',
	'http.request.header.accept',
	'http.request.header.accept-encoding',
	'http.request.header.accept-language',
	'http.request.header.content-length',
	'http.request.header.content-type',
	'user_agent.original',
	'user_agent.os.name',
	'user_agent.os.version',
	'user_agent.browser.name',
	'user_agent.browser.major_version',
	'user_agent.browser.version',
	'user_agent.engine.name',
	'user_agent.engine.version',
	'user_agent.device.type',
	'user_agent.device.vendor',
	'user_agent.device.model',
	'geo.timezone',
	'geo.continent.code',
	'geo.country.code',
	'geo.locality.name',
	'geo.locality.region'
];

describe('HTTP routes', () => {
	it('keeps global headers and route-specific caching and CORS on the same response', async () => {
		const origin = 'https://kofra.app';
		const cases = [
			{ path: '/robots.txt', status: 200, cache: 'public, max-age=3600', vary: null },
			{ path: '/missing', status: 404, cache: 'no-store', vary: null },
			{
				path: '/docs',
				method: 'OPTIONS',
				origin,
				status: 204,
				cache: 'no-store',
				vary: 'Origin, Authorization',
				allowOrigin: origin
			},
			{
				path: '/docs',
				method: 'OPTIONS',
				status: 204,
				cache: 'no-store',
				vary: 'Origin, Authorization'
			},
			{
				path: '/docs',
				method: 'OPTIONS',
				origin: 'https://foreign.example',
				status: 403,
				cache: 'no-store',
				vary: null
			},
			{
				path: '/mcp',
				origin,
				status: 503,
				cache: 'no-store',
				vary: 'Origin, Authorization',
				allowOrigin: origin,
				env: { KOFRA_API_ORIGIN: 'https://unknown.example' }
			}
		];
		for (const testCase of cases) {
			const headers = testCase.origin ? { Origin: testCase.origin } : undefined;
			const response = await call(
				testCase.path,
				{ method: testCase.method, headers },
				testCase.env
			);
			expect(response.status).toBe(testCase.status);
			expect(response.headers.get('Cache-Control')).toBe(testCase.cache);
			expect(response.headers.get('Vary')).toBe(testCase.vary);
			expect(response.headers.get('Access-Control-Allow-Origin')).toBe(
				testCase.allowOrigin ?? null
			);
			expect(response.headers.get('Kofra-Request-Id')).toMatch(/^[a-f0-9-]{36}$/);
			expect(response.headers.get('Kofra-MCP-Version')).toBe('00000000');
			expect(response.headers.get('X-Robots-Tag')).toBe(ROBOTS_HEADER_VALUE);
			if (testCase.status === 204) expect(response.body).toBeNull();
			await response.body?.cancel();
		}
	});

	it('correlates a response with fixed trace and log fields', async () => {
		const putSpanFields = vi.fn();
		const write = vi.fn(async () => {});
		const ctx = {
			tracing: { getActiveSpan: () => ({ updateName() {}, setAttributes: putSpanFields }) },
			exports: { RequestLog: { write } },
			waitUntil() {}
		} as unknown as ExecutionContext;
		const request = new Request(`${BASE}/private-marker?cursor=private-marker`, {
			method: 'PRIVATE-MARKER',
			headers: { 'User-Agent': 'private-marker', 'Kofra-Request-Id': 'private-marker' }
		});
		const response = await handler.fetch(
			request as Request<unknown, IncomingRequestCfProperties>,
			{} as Env,
			ctx
		);
		const requestId = response.headers.get('Kofra-Request-Id');
		expect(requestId).toMatch(/^[a-f0-9-]{36}$/);
		expect(write).toHaveBeenCalledExactlyOnceWith({
			requestId,
			method: 'OTHER',
			route: 'public',
			status: 404
		});
		const fields = Object.assign({}, ...putSpanFields.mock.calls.map(([attributes]) => attributes));
		expect(fields).toMatchObject({
			'kofra.request_id': requestId,
			'http.request.method': 'OTHER',
			'url.full': 'https://redacted.example.invalid/',
			'url.path': '/',
			'cloudflare.asn': 0
		});
		for (const key of INGRESS_ATTRIBUTES) expect(fields, key).toHaveProperty([key], '');
		expect(JSON.stringify(fields)).not.toContain('private-marker');
	});

	it('logs only validated request metadata at the RPC boundary', () => {
		using log = vi.spyOn(console, 'log').mockImplementation(() => {});
		using warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		using error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const event = {
			requestId: '01234567-89ab-cdef-0123-456789abcdef',
			method: 'POST',
			route: '/mcp',
			status: 200
		};
		const extra = { ...event, authorization: 'Bearer private-marker' };
		writeRequestLog(extra);
		writeRequestLog({ ...event, requestId: 'private-marker' });
		writeRequestLog({ ...event, method: 'private-marker' });
		writeRequestLog({ ...event, route: '/mcp?cursor=private-marker' });
		writeRequestLog({ ...event, status: 123456 });
		expect(log).toHaveBeenCalledExactlyOnceWith({ event: 'mcp_request', ...event });
		expect(warn).not.toHaveBeenCalled();
		expect(error).not.toHaveBeenCalled();
	});

	it('refuses authenticated workspace calls when the private transport is missing', async () => {
		const response = await call(
			'/mcp',
			{
				method: 'POST',
				headers: { ...MCP_HEADERS, Authorization: 'Bearer fixture-token' },
				body: INIT
			},
			{ PRIVATE_API: undefined }
		);
		expect(response.status).toBe(503);
		expect(response.headers.get('Cache-Control')).toBe('no-store');
	});

	it('returns the route response and request ID when telemetry throws synchronously', async () => {
		const ctx = {
			tracing: {
				getActiveSpan() {
					throw new Error('tracing unavailable');
				}
			},
			exports: {
				RequestLog: {
					write() {
						throw new Error('logging unavailable');
					}
				}
			},
			waitUntil() {}
		} as unknown as ExecutionContext;
		const request = new Request(`${BASE}/robots.txt`);
		const response = await handler.fetch(
			request as Request<unknown, IncomingRequestCfProperties>,
			{} as Env,
			ctx
		);
		expect(response.status).toBe(200);
		expect(response.headers.get('Kofra-Request-Id')).toMatch(/^[a-f0-9-]{36}$/);
	});

	it('sets X-Robots-Tag: noindex on every route, status and method', async () => {
		const requests: [string, RequestInit?][] = [
			['/'],
			['/robots.txt'],
			['/llms.txt'],
			['/.well-known/mcp.json'],
			['/docs/overview.md'],
			['/docs/errors/bucket_not_found.md'],
			['/docs/no-such-page.md'],
			['/no-such-route'],
			['/robots.txt', { method: 'HEAD' }],
			['/robots.txt', { method: 'POST' }],
			['/docs', { method: 'GET' }],
			['/docs', { method: 'OPTIONS' }],
			['/docs', { method: 'POST', headers: MCP_HEADERS, body: INIT }],
			[
				'/docs',
				{ method: 'POST', headers: { ...MCP_HEADERS, Origin: 'https://evil.example' }, body: INIT }
			],
			['/docs', { method: 'POST', headers: MCP_HEADERS, body: '{not json' }]
		];
		const statuses = new Set<number>();
		for (const [path, init] of requests) {
			const res = await call(path, init);
			statuses.add(res.status);
			expect(res.headers.get('X-Robots-Tag'), `${init?.method ?? 'GET'} ${path}`).toBe(
				ROBOTS_HEADER_VALUE
			);
			await res.body?.cancel();
		}
		expect([...statuses].filter((s) => s >= 400).length).toBeGreaterThanOrEqual(3);
	});

	it('serves robots.txt that disallows everything', async () => {
		const res = await call('/robots.txt');
		expect(res.status).toBe(200);
		expect(res.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
		expect(await res.text()).toBe('User-agent: *\nDisallow: /\n');
	});

	it('serves /.well-known/mcp.json naming both endpoints and their auth, on this origin', async () => {
		const res = await call('/.well-known/mcp.json');
		expect(res.status).toBe(200);
		expect(res.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
		const doc = (await res.json()) as { servers: Record<string, unknown>[] };
		expect(doc.servers).toHaveLength(2);
		expect(doc.servers[0]).toMatchObject({
			name: 'kofra-docs',
			url: `${BASE}/docs`,
			transport: 'streamable-http',
			authentication: 'none'
		});
		expect(doc.servers[1]).toMatchObject({
			name: 'kofra',
			url: `${BASE}/mcp`,
			transport: 'streamable-http',
			authentication: 'bearer'
		});
	});

	it('serves llms.txt with a Markdown link to every docs page, and the pages themselves', async () => {
		const res = await call('/llms.txt');
		const text = await res.text();
		expect(text).toMatch(/^# Kofra documentation\n/);
		for (const p of content.pages) expect(text).toContain(`](${BASE}/docs/${p.slug}.md)`);
		expect(text).not.toContain(content.publicBase);

		const page = await call('/docs/errors/bucket_not_found.md');
		expect(page.headers.get('Content-Type')).toBe('text/markdown; charset=utf-8');
		expect(await page.text()).toMatch(/^# Bucket not found/);
		expect((await call('/docs/no-such-page.md')).status).toBe(404);
	});

	it('answers HEAD without a body and refuses other methods on static routes', async () => {
		const cases = [
			['/', 200, 'text/plain'],
			['/robots.txt', 200, 'text/plain'],
			['/llms.txt', 200, 'text/markdown'],
			['/.well-known/mcp.json', 200, 'application/json'],
			['/docs/overview.md', 200, 'text/markdown'],
			['/docs/absent.md', 404, 'text/plain']
		] as const;
		for (const [path, status, type] of cases) {
			const head = await call(path, { method: 'HEAD' });
			expect(head.status).toBe(status);
			expect(head.headers.get('Content-Type')).toBe(`${type}; charset=utf-8`);
			expect(head.headers.get('Cache-Control')).toBe(
				status === 200 ? 'public, max-age=3600' : 'no-store'
			);
			expect(head.body).toBeNull();

			const post = await call(path, { method: 'POST' });
			expect(post.status).toBe(405);
			expect(post.headers.get('Allow')).toBe('GET, HEAD');
			expect(post.headers.get('Cache-Control')).toBe('no-store');
			expect(await post.text()).toBe('Method not allowed\n');
		}
		const unmatched = await call('/absent', { method: 'POST' });
		expect(unmatched.status).toBe(404);
		expect(unmatched.headers.get('Allow')).toBeNull();
		expect(await unmatched.text()).toBe('Not found\n');
	});
});

describe('Origin validation on the MCP endpoint', () => {
	const post = (origin?: string) =>
		call('/docs', {
			method: 'POST',
			headers: origin ? { ...MCP_HEADERS, Origin: origin } : MCP_HEADERS,
			body: INIT
		});

	it('accepts a request without Origin (non-browser clients)', async () => {
		const res = await post();
		expect(res.status).toBe(200);
		await res.body?.cancel();
	});

	it('accepts allow-listed browser origins', async () => {
		for (const origin of [
			'https://kofra.app',
			'https://console.kofra.app',
			'http://localhost:6274'
		]) {
			const res = await post(origin);
			expect(res.status, origin).toBe(200);
			await res.body?.cancel();
		}
	});

	it('refuses cross-origin browser requests and malformed origins with 403', async () => {
		for (const origin of [
			'https://evil.example',
			'https://kofra.app.evil.example',
			'https://evilkofra.app',
			'null',
			'file://',
			'http://localhost:6274/',
			'http://user@localhost:6274',
			'HTTP://localhost:6274'
		]) {
			const res = await post(origin);
			expect(res.status, origin).toBe(403);
			await res.body?.cancel();
		}
	});
});

describe('Cache hints (2026-07-28)', () => {
	it('marks public resource reads and lists but leaves credential-dependent tool lists uncacheable', async () => {
		const bodies: string[] = [];
		const client = await connect('modern', bodies);
		await client.readResource({ uri: 'kofra://openapi' });
		await client.listResources();
		await client.listTools();
		await client.close();
		const results = bodies.filter((b) => b.trim().startsWith('{')).map((b) => JSON.parse(b).result);
		const cacheable = results.filter((r) => r?.resources || r?.contents);
		expect(cacheable).toHaveLength(2);
		for (const r of cacheable) expect(r).toMatchObject({ ttlMs: 3600000, cacheScope: 'public' });
		const toolList = results.find((r) => r?.tools);
		expect(toolList).toMatchObject({ ttlMs: 0, cacheScope: 'private' });
	});
});
