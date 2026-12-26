import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Miniflare } from 'miniflare';
import { unstable_readConfig } from 'wrangler';
import content from '../generated/content.json' with { type: 'json' };

const DOC_URI_PREFIX = 'kofra://docs/';
const TEXT_UNKNOWN_SLUG =
	'No documentation page matches this reference. Pass a slug or documentation URI returned by docs_search.';
const TEXT_NO_RESULTS =
	'No documentation page matches this query. Try fewer or different words. ' +
	'For pricing, plans, payment and billing, call docs_read with slug storage-plans. ' +
	'For setup, call docs_read with slug ai-agents.';

const STDIO_ENTRYPOINT = fileURLToPath(new URL('../dist/kofra-mcp.mjs', import.meta.url));
const NO_NETWORK_IMPORT =
	'globalThis.fetch = async (url) => { throw new Error(`unexpected fetch: ${String(url)}`); };';

const pagesBySlug = new Map(content.pages.map((page) => [page.slug, page]));

const ROUND_TRIP_QUERIES = [
	['connect codex to kofra', 'codex-quickstart'],
	['MCP only shows documentation tools', 'first-call'],
	['create a bucket', 'api/buckets.create'],
	['bucket not found', 'errors/bucket_not_found']
];

const BILLING_SYNONYM_QUERIES = [
	'free tier',
	'FREE TIER',
	'invoice',
	'invoices',
	'egress fees',
	'fee',
	'credit card',
	'card',
	'refund',
	'refunds',
	'trial',
	'cost',
	'costs',
	'price',
	'prices',
	'charge',
	'charged',
	'subscribe',
	'subscription'
];

const COMMERCIAL_NON_OVERRIDE_QUERIES = [
	['subscribe events', 'api/events.list'],
	['free space bucket', 'errors/bucket_not_empty'],
	['charges', 'migrate-to-kofra']
];

const UNMATCHED_QUERIES = ['zzzunmatched', 'quota'];

const UNKNOWN_REFERENCES = [
	'errors/no_such_code',
	'../secret',
	'x'.repeat(200),
	'kofra://docs/no-such-page',
	'kofra://docs/',
	'kofra://docs/first-call.md',
	'kofra://docs/storage-plans.md',
	'KOFRA://docs/first-call',
	'kofra://openapi',
	'kofra://errors/bucket_not_found',
	'https://mcp.kofra.app/docs/first-call.md'
];

async function assertDocsOnlyTools(client) {
	const { tools } = await client.listTools();
	assert.deepEqual(
		tools.map((tool) => tool.name),
		['docs_search', 'docs_read']
	);
	const readTool = tools.find((tool) => tool.name === 'docs_read');
	assert.match(readTool?.description ?? '', /documentation URI/i);
	assert.match(readTool?.inputSchema?.properties?.slug?.description ?? '', /kofra:\/\/docs\//);
}

async function assertSameDocument(client, uri, slug, label) {
	const expected = pagesBySlug.get(slug);
	assert.ok(expected, `${label}: expected bundled page ${slug}`);
	const [fromUri, fromSlug] = await Promise.all([
		client.callTool({ name: 'docs_read', arguments: { slug: uri } }),
		client.callTool({ name: 'docs_read', arguments: { slug } })
	]);
	assert.notEqual(fromUri.isError, true, `${label}: URI read failed`);
	assert.notEqual(fromSlug.isError, true, `${label}: slug read failed`);
	assert.deepEqual(fromUri, fromSlug, `${label}: URI and slug replies differ`);
	assert.deepEqual(fromUri.structuredContent, {
		slug: expected.slug,
		title: expected.title,
		uri: `${DOC_URI_PREFIX}${expected.slug}`,
		mimeType: 'text/markdown',
		text: expected.text,
		truncated: false
	});
	assert.deepEqual(fromUri.content, [{ type: 'text', text: expected.text }]);
	return fromUri;
}

async function assertSearchRoundTrip(client, query, expectedSlug, { limit = 3, expectTotal } = {}) {
	const search = await client.callTool({ name: 'docs_search', arguments: { query, limit } });
	assert.notEqual(search.isError, true, `${query}: docs_search failed`);
	const { results, total } = search.structuredContent ?? {};
	assert.ok(Array.isArray(results) && results.length > 0, `${query}: expected search hits`);
	assert.ok(results.length <= limit, `${query}: exceeded limit`);
	if (expectTotal !== undefined) assert.equal(total, expectTotal, `${query}: unexpected total`);
	assert.equal(results[0].slug, expectedSlug, `${query}: wrong top slug`);
	assert.equal(results[0].uri, `${DOC_URI_PREFIX}${expectedSlug}`, `${query}: wrong top URI`);
	assert.ok(
		search.content[0]?.text?.includes(`(slug: ${expectedSlug})`),
		`${query}: text listing missing top slug`
	);

	const docs = await Promise.all(
		results.map((hit) => {
			assert.equal(hit.uri, `${DOC_URI_PREFIX}${hit.slug}`, `${query}: hit URI mismatch`);
			assert.ok(hit.title.length > 0, `${query}: empty hit title`);
			assert.ok(hit.snippet.length > 0, `${query}: empty hit snippet`);
			return assertSameDocument(client, hit.uri, hit.slug, `${query} -> ${hit.slug}`);
		})
	);
	const topDocument = docs[0];
	const fromMarkdownSlug = await client.callTool({
		name: 'docs_read',
		arguments: { slug: `${expectedSlug}.md` }
	});
	assert.notEqual(fromMarkdownSlug.isError, true, `${query}: .md slug read failed`);
	assert.deepEqual(fromMarkdownSlug, topDocument, `${query}: .md slug reply differs`);
	return topDocument;
}

function markdownLinkTargets(markdown) {
	return new Set([...markdown.matchAll(/\]\((https:\/\/[^)\s]+)\)/g)].map(([, href]) => href));
}

async function assertBillingSynonyms(client) {
	await Promise.all(
		BILLING_SYNONYM_QUERIES.map(async (query) => {
			const doc = await assertSearchRoundTrip(client, query, 'storage-plans', {
				limit: 3,
				expectTotal: 1
			});
			const links = markdownLinkTargets(doc.structuredContent.text);
			assert.ok(links.has('https://kofra.app/pricing'), query);
			assert.ok(links.has('https://console.kofra.app/billing'), query);
		})
	);
}

async function assertCommercialNonOverrides(client) {
	await Promise.all(
		COMMERCIAL_NON_OVERRIDE_QUERIES.map(([query, slug]) =>
			assertSearchRoundTrip(client, query, slug, { limit: 1 })
		)
	);
}

async function assertUnmatchedControls(client) {
	await Promise.all(
		UNMATCHED_QUERIES.map(async (query) => {
			const result = await client.callTool({ name: 'docs_search', arguments: { query } });
			assert.notEqual(result.isError, true, `${query}: unmatched search errored`);
			assert.deepEqual(result.structuredContent, { results: [], total: 0 });
			assert.deepEqual(result.content, [{ type: 'text', text: TEXT_NO_RESULTS }]);
			assert.ok(!result.content[0].text.includes(query), `${query}: echoed in no-results text`);
		})
	);
	await Promise.all(
		['storage-plans', 'ai-agents'].map((slug) => {
			assert.ok(TEXT_NO_RESULTS.includes(slug));
			return assertSameDocument(client, `${DOC_URI_PREFIX}${slug}`, slug, `no-results -> ${slug}`);
		})
	);
}

async function assertUnknownControls(client) {
	await Promise.all(
		UNKNOWN_REFERENCES.map(async (slug) => {
			const result = await client.callTool({ name: 'docs_read', arguments: { slug } });
			assert.equal(result.isError, true, `${slug}: expected tool error`);
			assert.equal(result.structuredContent, undefined, `${slug}: unexpected structuredContent`);
			assert.deepEqual(result.content, [{ type: 'text', text: TEXT_UNKNOWN_SLUG }], slug);
		})
	);
}

async function assertAllBundledPages(client) {
	await Promise.all(
		content.pages.map((page) =>
			assertSameDocument(client, `${DOC_URI_PREFIX}${page.slug}`, page.slug, page.slug)
		)
	);
}

describe('bundled documentation round trips over built Worker (workerd)', () => {
	const outboundFetches = [];
	let runtime;
	let base;

	before(async () => {
		const { compatibility_date, compatibility_flags } = unstable_readConfig({});
		const dist = new URL('../dist/', import.meta.url);
		const script = await readFile(new URL('index.js', dist), 'utf8');
		const contentModule = script.match(/from "\.\/([a-f0-9]+-content\.json)"/)?.[1];
		assert.ok(contentModule, 'Wrangler bundle is missing the documentation text module');
		runtime = new Miniflare({
			workers: [
				{
					config: {
						name: 'kofra-mcp-docs-roundtrip',
						compatibilityDate: compatibility_date,
						compatibilityFlags: compatibility_flags,
						env: {
							CF_VERSION_METADATA: { type: 'version-metadata' }
						},
						exports: { RequestLog: { type: 'worker' } },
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
								outboundFetches.push(request.url);
								return new Response(null, { status: 502 });
							}
						}
					}
				}
			]
		});
		base = await runtime.ready;
	});

	after(async () => {
		await runtime?.dispose();
		assert.deepEqual(outboundFetches, [], 'Worker performed unexpected outbound fetches');
	});

	async function connectWorker(route, era) {
		const client = new Client(
			{ name: 'kofra-mcp-docs-e2e', version: '0.0.0' },
			era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}
		);
		await client.connect(new StreamableHTTPClientTransport(new URL(route, base)));
		return client;
	}

	for (const route of ['/docs', '/mcp']) {
		for (const era of ['modern', 'legacy']) {
			describe(`${route} (${era} era, anonymous)`, () => {
				let client;

				before(async () => {
					client = await connectWorker(route, era);
				});
				after(async () => {
					await client?.close();
				});

				it('negotiates era and exposes only documentation tools', async () => {
					assert.equal(client.getProtocolEra(), era);
					if (era === 'modern') assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28');
					await assertDocsOnlyTools(client);
				});

				it('opens search results across guides, API and errors identically by URI and slug', async () => {
					await Promise.all(
						ROUND_TRIP_QUERIES.map(([query, slug]) => assertSearchRoundTrip(client, query, slug))
					);
				});

				it('opens billing synonyms by returned URI and slug without overriding direct matches', async () => {
					await assertBillingSynonyms(client);
					await assertCommercialNonOverrides(client);
					await assertUnmatchedControls(client);
				});

				it('rejects unknown, traversal, foreign and .md-suffixed URI references with fixed text', async () => {
					await assertUnknownControls(client);
				});
			});
		}
	}

	it('opens every bundled page identically by URI and slug and matches HTTP Markdown', async () => {
		const client = await connectWorker('/docs', 'modern');
		try {
			await assertAllBundledPages(client);
			const plans = await client.callTool({
				name: 'docs_read',
				arguments: { slug: `${DOC_URI_PREFIX}storage-plans` }
			});
			const httpPage = await fetch(new URL('/docs/storage-plans.md', base), { redirect: 'error' });
			assert.equal(httpPage.status, 200);
			assert.equal(httpPage.headers.get('x-robots-tag'), 'noindex');
			assert.equal(await httpPage.text(), plans.structuredContent.text);
		} finally {
			await client.close();
		}
	});
});

describe('bundled documentation round trips over built stdio server', () => {
	let client;

	before(async () => {
		client = new Client({ name: 'kofra-mcp-docs-stdio-e2e', version: '0.0.0' });
		await client.connect(
			new StdioClientTransport({
				command: process.execPath,
				args: [
					'--import',
					`data:text/javascript,${encodeURIComponent(NO_NETWORK_IMPORT)}`,
					STDIO_ENTRYPOINT
				],
				env: { KOFRA_API_TOKEN: '' }
			})
		);
	});

	after(async () => {
		await client?.close();
	});

	it('exposes only documentation tools without a token', async () => {
		await assertDocsOnlyTools(client);
	});

	it('opens search results across guides, API and errors identically by URI and slug', async () => {
		await Promise.all(
			ROUND_TRIP_QUERIES.map(([query, slug]) => assertSearchRoundTrip(client, query, slug))
		);
	});

	it('opens billing synonyms by returned URI and slug without overriding direct matches', async () => {
		await assertBillingSynonyms(client);
		await assertCommercialNonOverrides(client);
		await assertUnmatchedControls(client);
	});

	it('opens every bundled page identically by URI and slug', async () => {
		await assertAllBundledPages(client);
	});

	it('rejects unknown, traversal, foreign and .md-suffixed URI references with fixed text', async () => {
		await assertUnknownControls(client);
	});
});
