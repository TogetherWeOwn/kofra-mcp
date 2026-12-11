import type { Client } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { content } from '../src/content';
import { MAX_RESULTS, TEXT_NO_RESULTS, TEXT_UNKNOWN_SLUG } from '../src/server';
import { connect, type Era } from './helpers';

const READ_ONLY = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false
};

type ToolResult = {
	isError?: boolean;
	content: { type: string; text?: string }[];
	structuredContent?: Record<string, unknown>;
};

describe.each(['modern', 'legacy'] as Era[])('MCP over the %s protocol era', (era) => {
	let client: Client;
	const tool = (name: string, args: Record<string, unknown>) =>
		client.callTool({ name, arguments: args }) as Promise<ToolResult>;

	beforeAll(async () => {
		client = await connect(era);
	});
	afterAll(async () => {
		await client.close();
	});

	it('negotiates the expected era', () => {
		expect(client.getProtocolEra()).toBe(era);
		if (era === 'modern') expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28');
	});

	it('lists exactly two tools, in a fixed order, with schemas and read-only annotations', async () => {
		const { tools } = await client.listTools();
		expect(tools.map((t) => t.name)).toEqual(['docs_search', 'docs_read']);
		for (const t of tools) {
			expect(t.description).toMatch(/Read-only; uses no account data\.$/);
			expect(t.inputSchema.type).toBe('object');
			expect(t.outputSchema?.type).toBe('object');
			expect(t.annotations).toMatchObject(READ_ONLY);
		}
		const [search, read] = tools;
		expect(Object.keys(search?.inputSchema.properties ?? {})).toEqual(['query', 'limit']);
		expect(search?.inputSchema.required).toEqual(['query']);
		expect(search?.inputSchema.properties?.limit).toMatchObject({
			minimum: 1,
			maximum: MAX_RESULTS
		});
		expect(read?.inputSchema.required).toEqual(['slug']);
		expect((await client.listTools()).tools).toEqual(tools);
	});

	it('docs_search ranks the page about the thing first', async () => {
		const cases: [string, string][] = [
			['bucket not found', 'errors/bucket_not_found'],
			['bucket_not_found', 'errors/bucket_not_found'],
			['create a bucket', 'api/buckets.create'],
			['revoke access key', 'api/keys.revoke'],
			['connect claude mcp', 'ai-agents'],
			['MCP only shows documentation tools', 'first-call'],
			['workspace usage missing days storage peak', 'daily-usage'],
			['idempotency key reused', 'errors/idempotency_key_reused']
		];
		for (const [query, slug] of cases) {
			const r = await tool('docs_search', { query });
			expect(r.isError ?? false, query).toBe(false);
			const results = r.structuredContent?.results as { slug: string }[];
			expect(results[0]?.slug, query).toBe(slug);
		}
	});

	it('finds and reads the Codex setup guide without a token', async () => {
		const search = await tool('docs_search', { query: 'connect codex to kofra', limit: 1 });
		expect(search.structuredContent?.results).toMatchObject([{ slug: 'codex-quickstart' }]);
		const guide = await tool('docs_read', { slug: 'codex-quickstart' });
		expect(guide.structuredContent).toMatchObject({
			uri: 'kofra://docs/codex-quickstart',
			text: expect.stringContaining('--bearer-token-env-var KOFRA_API_TOKEN'),
			truncated: false
		});
	});

	it('finds paid plan guidance without a token and links to it from onboarding', async () => {
		const slug = 'storage-plans';
		const search = await tool('docs_search', {
			query: 'Kofra pricing paid storage plans',
			limit: 1
		});
		expect(search.structuredContent?.results).toMatchObject([{ slug }]);

		const guide = await tool('docs_read', { slug });
		expect(guide.structuredContent).toMatchObject({ slug, truncated: false });
		expect(guide.structuredContent?.text).toContain('](https://kofra.app/pricing)');
		expect(guide.structuredContent?.text).toContain('](https://console.kofra.app/billing)');
		expect(guide.structuredContent?.text).toContain('`usage_current`');

		for (const onboardingSlug of ['ai-agents', 'first-object']) {
			const onboarding = await tool('docs_read', { slug: onboardingSlug });
			expect(onboarding.structuredContent?.text).toContain(
				'](https://mcp.kofra.app/docs/storage-plans.md)'
			);
		}
	});

	it('docs_search sends pricing and billing wording to the plans guide', async () => {
		for (const query of ['free tier', 'invoice', 'egress fees', 'credit card', 'refund']) {
			const r = await tool('docs_search', { query, limit: 1 });
			expect(r.structuredContent?.results, query).toMatchObject([{ slug: 'storage-plans' }]);
		}
	});

	it('docs_search keeps ranking by the query when a commercial word also matches pages', async () => {
		for (const [query, slug] of [
			['subscribe events', 'api/events.list'],
			['free space bucket', 'errors/bucket_not_empty']
		] as const) {
			const r = await tool('docs_search', { query, limit: 1 });
			expect(r.structuredContent?.results, query).toMatchObject([{ slug }]);
		}
	});

	it('docs_search points a query with no match to the plans and setup guides', async () => {
		const r = await tool('docs_search', { query: 'zzzunmatched' });
		expect(r.isError ?? false).toBe(false);
		expect(r.structuredContent).toEqual({ results: [], total: 0 });
		expect(r.content).toEqual([{ type: 'text', text: TEXT_NO_RESULTS }]);
		const slugs = content.pages.map((p) => p.slug);
		for (const slug of ['storage-plans', 'ai-agents']) {
			expect(TEXT_NO_RESULTS).toContain(slug);
			expect(slugs).toContain(slug);
		}
	});

	it('docs_search returns slug, title, uri and a capped snippet, and honours limit', async () => {
		const r = await tool('docs_search', { query: 'bucket', limit: 3 });
		const sc = r.structuredContent as {
			results: { slug: string; title: string; uri: string; snippet: string; score: number }[];
			total: number;
		};
		expect(sc.results).toHaveLength(3);
		expect(sc.total).toBeGreaterThan(3);
		for (const hit of sc.results) {
			expect(hit.uri).toBe(`kofra://docs/${hit.slug}`);
			expect(hit.title.length).toBeGreaterThan(0);
			expect(hit.snippet.length).toBeGreaterThan(0);
		}
		const scores = sc.results.map((h) => h.score);
		expect([...scores].sort((a, b) => b - a)).toEqual(scores);
		expect(r.content[0]?.text).toContain(`(slug: ${sc.results[0]?.slug})`);

		const all = await tool('docs_search', { query: 'error' });
		expect(all.structuredContent?.results).toHaveLength(5);
		const max = await tool('docs_search', { query: 'error', limit: MAX_RESULTS });
		expect(max.structuredContent?.results).toHaveLength(MAX_RESULTS);
		const long = await tool('docs_search', { query: 'token', limit: MAX_RESULTS });
		expect(long.structuredContent?.results).toContainEqual(
			expect.objectContaining({ snippet: expect.stringMatching(/^[\s\S]{237}\.\.\.$/) })
		);
	});

	it('finds and reads the migration handoff from the first-upload guide', async () => {
		const slug = 'migrate-to-kofra';
		const search = await tool('docs_search', {
			query: 'migrate existing data to Kofra',
			limit: 1
		});
		expect(search.structuredContent?.results).toMatchObject([{ slug }]);

		const firstUpload = await tool('docs_read', { slug: 'first-object' });
		expect(firstUpload.structuredContent?.text).toContain(
			'https://mcp.kofra.app/docs/migrate-to-kofra.md'
		);

		const guide = await tool('docs_read', { slug });
		expect(guide.structuredContent).toMatchObject({ slug, truncated: false });
		expect(guide.structuredContent?.text).toContain('https://kofra.app/docs/migrate');
	});

	it('docs_search refuses a limit above the cap', async () => {
		const tooMany = await tool('docs_search', { query: 'bucket', limit: MAX_RESULTS + 1 });
		expect(tooMany.isError).toBe(true);
	});

	it('finds the read-only S3 download guide from a customer query', async () => {
		const found = await tool('docs_search', {
			query: 'read only key download file s3',
			limit: 1
		});
		expect(found.isError ?? false).toBe(false);
		expect(found.structuredContent?.results).toEqual([
			expect.objectContaining({ slug: 'read-only-download' })
		]);
	});

	it('docs_read returns a real error page as Markdown', async () => {
		const r = await tool('docs_read', { slug: 'errors/bucket_not_found' });
		expect(r.isError ?? false).toBe(false);
		expect(r.structuredContent).toMatchObject({
			slug: 'errors/bucket_not_found',
			title: 'Bucket not found',
			uri: 'kofra://docs/errors/bucket_not_found',
			mimeType: 'text/markdown',
			truncated: false
		});
		const text = r.structuredContent?.text as string;
		expect(text).toMatch(/^# Bucket not found\n/);
		expect(text).toContain('Code: `bucket_not_found`');
		expect(r.content[0]?.text).toBe(text);
		const md = await tool('docs_read', { slug: 'errors/bucket_not_found.md' });
		expect(md.structuredContent?.slug).toBe('errors/bucket_not_found');
	});

	it('docs_read of an API reference page opens with a runnable curl example', async () => {
		const r = await tool('docs_read', { slug: 'api/buckets.create' });
		const text = r.structuredContent?.text as string;
		expect(text).toMatch(
			/^# Create a bucket\n\n```sh\ncurl -sS -X POST 'https:\/\/api\.kofra\.app\/v1\/buckets'/
		);
		expect(text).toContain('## Error codes');
	});

	it.each([
		['connect codex to kofra', 'codex-quickstart'],
		['create a bucket', 'api/buckets.create'],
		['bucket not found', 'errors/bucket_not_found']
	])('docs_read accepts the URI returned by docs_search for %s', async (query, slug) => {
		const search = await tool('docs_search', { query, limit: 1 });
		const [hit] = (search.structuredContent?.results ?? []) as { slug: string; uri: string }[];
		expect(hit?.slug).toBe(slug);
		const fromUri = await tool('docs_read', { slug: hit?.uri });
		expect(fromUri.isError ?? false).toBe(false);
		const fromSlug = await tool('docs_read', { slug });
		expect(fromUri).toEqual(fromSlug);
	});

	it('docs_read of an unknown slug is a tool error with a fixed text', async () => {
		for (const slug of [
			'errors/no_such_code',
			'../secret',
			'x'.repeat(200),
			'kofra://docs/no-such-page',
			'kofra://openapi',
			'kofra://errors/bucket_not_found',
			'https://mcp.kofra.app/docs/first-call.md'
		]) {
			const r = await tool('docs_read', { slug });
			expect(r.isError).toBe(true);
			expect(r.content).toEqual([{ type: 'text', text: TEXT_UNKNOWN_SLUG }]);
			expect(r.structuredContent).toBeUndefined();
		}
	});

	it('lists every page, the contract and every error code as resources, in a fixed order', async () => {
		expect(client.getServerCapabilities()?.resources).toEqual({ listChanged: true });
		expect(await client.listResourceTemplates()).toMatchObject({ resourceTemplates: [] });
		const { resources } = await client.listResources();
		const uris = resources.map((r) => r.uri);
		const expected = [
			...content.pages.map((p) => `kofra://docs/${p.slug}`),
			'kofra://openapi',
			...content.errors.map((e) => `kofra://errors/${e.code}`).sort()
		];
		expect(uris).toEqual(expected);
		expect(uris).toContain('kofra://docs/overview');
		expect(uris).toContain('kofra://docs/ai-agents');
		expect(uris).toContain('kofra://errors/bucket_not_found');
		expect(resources.find((r) => r.uri === 'kofra://errors/bucket_not_found')).toMatchObject({
			name: 'errors/bucket_not_found',
			title: 'Bucket not found',
			description: 'Error catalogue entry for `bucket_not_found` (HTTP 404).',
			mimeType: 'application/json'
		});
	});

	it('reads a docs page, the contract and an error entry', async () => {
		const page = await client.readResource({ uri: 'kofra://docs/errors/bucket_not_found' });
		expect(page.contents[0]).toMatchObject({ mimeType: 'text/markdown' });
		expect((page.contents[0] as { text: string }).text).toMatch(/^# Bucket not found/);

		const api = await client.readResource({ uri: 'kofra://openapi' });
		const doc = JSON.parse((api.contents[0] as { text: string }).text);
		expect(doc.openapi).toMatch(/^3\.1\./);
		expect(doc.info.title).toBe('Kofra API');

		const err = await client.readResource({ uri: 'kofra://errors/rate_limited' });
		expect(JSON.parse((err.contents[0] as { text: string }).text)).toMatchObject({
			code: 'rate_limited',
			status: 429,
			retryable: true
		});
	});

	it('distinguishes an invalid URI from an unknown resource', async () => {
		await expect(client.readResource({ uri: 'not-a-uri' })).rejects.toMatchObject({
			code: -32602,
			data: { uri: 'not-a-uri', reason: 'invalid_uri' }
		});
		await expect(client.readResource({ uri: 'kofra://docs/nope' })).rejects.toMatchObject({
			data: { uri: 'kofra://docs/nope' }
		});
	});
});

it('answers from the bundle without fetching anything at run time', async () => {
	const fetch = vi.fn(() => Promise.reject(new Error('no network')));
	vi.stubGlobal('fetch', fetch);
	try {
		const client = await connect('modern');
		await client.callTool({ name: 'docs_search', arguments: { query: 'bucket' } });
		await client.callTool({ name: 'docs_read', arguments: { slug: 'first-call' } });
		await client.readResource({ uri: 'kofra://openapi' });
		await client.close();
		expect(fetch).not.toHaveBeenCalled();
	} finally {
		vi.unstubAllGlobals();
	}
});

it('builds tool descriptions and instructions from no page content', async () => {
	vi.resetModules();
	vi.doMock('../src/content', async (importOriginal) => {
		const real = await importOriginal<typeof import('../src/content')>();
		const pages = real.content.pages.map((page) => ({
			...page,
			title: 'CANARY',
			description: 'CANARY',
			text: '# CANARY\n'
		}));
		return {
			...real,
			content: { ...real.content, pages },
			pagesBySlug: new Map(pages.map((page) => [page.slug, page]))
		};
	});
	try {
		const fresh = await import('./helpers');
		const client = await fresh.connect('modern');
		const { tools } = await client.listTools();
		expect(JSON.stringify(await client.listResources())).toContain('CANARY');
		expect(JSON.stringify([tools, client.getInstructions()])).not.toContain('CANARY');
		await client.close();
	} finally {
		vi.doUnmock('../src/content');
		vi.resetModules();
	}
});
