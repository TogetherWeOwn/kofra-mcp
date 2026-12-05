import {
	McpServer,
	ProtocolError,
	ProtocolErrorCode,
	ResourceNotFoundError,
	type CallToolResult
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import { content, errorsByCode, pagesBySlug } from './content';
import { registerManagementTools } from './management';
import { capUtf8, stripControls } from './sanitize';
import { search } from './search';
import { cacheToolSchema } from './tool-schema';

export const SERVER_NAME = 'kofra-docs';
export const SERVER_VERSION = '0.1.0';

/** Largest page text returned inline (1 MiB). */
export const MAX_PAGE_BYTES = 1024 * 1024;
/** Most search results returned in one call. */
export const MAX_RESULTS = 20;
const DEFAULT_RESULTS = 5;
const DOC_URI_PREFIX = 'kofra://docs/';

/** Public documentation: shared caches may keep it for an hour. */
const PUBLIC_HOUR = { ttlMs: 60 * 60 * 1000, cacheScope: 'public' } as const;

// Every tool only reads static, bundled documentation.
const READ_ONLY = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false
} as const;

// Fixed texts. No request value is ever spliced into them.
export const TEXT_UNKNOWN_SLUG =
	'No documentation page matches this reference. Pass a slug or documentation URI returned by docs_search.';
export const TEXT_FAILED = 'The documentation server could not complete this request.';
export const TEXT_NO_RESULTS =
	'No documentation page matches this query. Try fewer or different words. ' +
	'For pricing, plans, payment and billing, call docs_read with slug storage-plans. ' +
	'For setup, call docs_read with slug ai-agents.';

const DOCS_INSTRUCTIONS =
	'Kofra documentation: API conventions, a reference page per API operation and the error catalogue. ' +
	'Use docs_search to find pages, then docs_read with a slug to read one. ' +
	'For workspace setup and a read-only usage quickstart, call docs_read with slug ai-agents. ' +
	'If you expected workspace tools or your first workspace call failed, call docs_read with slug first-call.';
const MANAGEMENT_INSTRUCTIONS =
	'Management tools use your Kofra API token and its scopes. ' +
	'For a read-only usage check, use whoami to verify the workspace and the usage:read scope, ' +
	'then call usage_current for current limits or usage_get for an inclusive UTC date range.';

// Tool descriptions are static and reviewed; nothing from a request or from
// page content ever becomes part of one.
const SEARCH_DESCRIPTION =
	'Search the Kofra documentation: API conventions, the API reference (one page per operation, ' +
	'each with a runnable curl example) and the error catalogue (one page per error code). ' +
	'Returns pages ranked by relevance, each with its slug, title and a short snippet. ' +
	'Read a full page with docs_read. Read-only; uses no account data.';
const READ_DESCRIPTION =
	'Read one Kofra documentation page as Markdown using its slug or documentation URI from docs_search. ' +
	'Use slug "first-call" to troubleshoot your workspace connection. Read-only; uses no account data.';

const searchInput = z.object({
	query: z.string().min(1).max(500).describe('Words to look for, for example "create bucket".'),
	limit: z
		.number()
		.int()
		.min(1)
		.max(MAX_RESULTS)
		.optional()
		.describe(`Most results to return, 1 to ${MAX_RESULTS}. Default ${DEFAULT_RESULTS}.`)
});

const searchOutput = z.object({
	results: z.array(
		z.object({
			slug: z.string(),
			title: z.string(),
			uri: z.string(),
			snippet: z.string(),
			score: z.number()
		})
	),
	total: z.number().int().describe('Pages that matched, before the limit.')
});

const readInput = z.object({
	slug: z
		.string()
		.min(1)
		.max(200)
		.describe(
			'Page slug or documentation URI from docs_search, for example "kofra://docs/first-call".'
		)
});

const readOutput = z.object({
	slug: z.string(),
	title: z.string(),
	uri: z.string(),
	mimeType: z.literal('text/markdown'),
	text: z.string(),
	truncated: z.boolean().describe('True when the page was cut at 1 MiB.')
});

const searchSchemas = {
	inputSchema: cacheToolSchema(searchInput),
	outputSchema: cacheToolSchema(searchOutput)
};
const readSchemas = {
	inputSchema: cacheToolSchema(readInput),
	outputSchema: cacheToolSchema(readOutput)
};

export const docUri = (slug: string) => `${DOC_URI_PREFIX}${slug}`;

function publicResource(
	name: string,
	uri: string,
	metadata: { title: string; description: string; mimeType: string },
	text: string
) {
	return { listing: { uri, name, ...metadata }, text };
}

// The catalogue is immutable for the lifetime of the Worker or stdio process.
function preparePublicResources() {
	const entries = [
		...content.pages.map((page) =>
			publicResource(
				`docs/${page.slug}`,
				docUri(page.slug),
				{ title: page.title, description: page.description, mimeType: 'text/markdown' },
				page.text
			)
		),
		publicResource(
			'openapi',
			'kofra://openapi',
			{
				title: 'Kofra API contract (OpenAPI 3.1)',
				description: 'The OpenAPI 3.1 description of the Kofra API.',
				mimeType: 'application/json'
			},
			content.openapi
		),
		...[...errorsByCode.values()]
			.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
			.map((entry) =>
				publicResource(
					`errors/${entry.code}`,
					`kofra://errors/${entry.code}`,
					{
						title: entry.title,
						description: `Error catalogue entry for \`${entry.code}\` (HTTP ${entry.status}).`,
						mimeType: 'application/json'
					},
					`${JSON.stringify(entry, null, 2)}\n`
				)
			)
	];
	return {
		listings: entries.map(({ listing }) => listing),
		byUri: new Map(entries.map((entry) => [entry.listing.uri, entry]))
	};
}

let publicResources: ReturnType<typeof preparePublicResources> | undefined;

function registerPublicResourceHandlers(server: McpServer['server']) {
	server.registerCapabilities({ resources: { listChanged: true } });
	server.setRequestHandler('resources/list', () => {
		publicResources ??= preparePublicResources();
		return { resources: publicResources.listings };
	});
	server.setRequestHandler('resources/templates/list', () => ({ resourceTemplates: [] }));
	server.setRequestHandler('resources/read', ({ params }) => {
		const uri = URL.parse(params.uri);
		if (!uri) {
			throw new ProtocolError(
				ProtocolErrorCode.InvalidParams,
				`Resource URI ${params.uri} is invalid`,
				{
					uri: params.uri,
					reason: 'invalid_uri'
				}
			);
		}
		publicResources ??= preparePublicResources();
		const entry = publicResources.byUri.get(uri.href);
		if (!entry) throw new ResourceNotFoundError(params.uri);
		return {
			contents: [{ uri: entry.listing.uri, mimeType: entry.listing.mimeType, text: entry.text }]
		};
	});
}

const failure = (text: string): CallToolResult => ({
	content: [{ type: 'text', text }],
	isError: true
});

/** A fresh server for each HTTP request or local stdio connection. */
export function createServer(workspace?: {
	token: string;
	origin: string;
	transport: typeof fetch;
}): McpServer {
	const server = new McpServer(
		{ name: SERVER_NAME, title: 'Kofra documentation', version: SERVER_VERSION },
		{
			instructions: workspace
				? `${DOCS_INSTRUCTIONS} ${MANAGEMENT_INSTRUCTIONS}`
				: DOCS_INSTRUCTIONS,
			cacheHints: {
				'resources/list': PUBLIC_HOUR,
				'resources/templates/list': PUBLIC_HOUR,
				'resources/read': PUBLIC_HOUR
			}
		}
	);

	// Registration order is the tools/list order.
	server.registerTool(
		'docs_search',
		{
			title: 'Search the Kofra documentation',
			description: SEARCH_DESCRIPTION,
			...searchSchemas,
			annotations: { title: 'Search the Kofra documentation', ...READ_ONLY }
		},
		async ({ query, limit }) => {
			try {
				const { hits, total } = search(query, limit ?? DEFAULT_RESULTS);
				const results = hits.map((h) => ({
					slug: h.page.slug,
					title: h.page.title,
					uri: docUri(h.page.slug),
					snippet: h.snippet,
					score: h.score
				}));
				const text =
					results.length === 0
						? TEXT_NO_RESULTS
						: results
								.map(
									(r, i) =>
										`${i + 1}. ${stripControls(r.title)} (slug: ${stripControls(r.slug)})\n   ${r.snippet}`
								)
								.join('\n');
				return {
					content: [{ type: 'text', text }],
					structuredContent: { results, total }
				};
			} catch {
				return failure(TEXT_FAILED);
			}
		}
	);

	server.registerTool(
		'docs_read',
		{
			title: 'Read a Kofra documentation page',
			description: READ_DESCRIPTION,
			...readSchemas,
			annotations: { title: 'Read a Kofra documentation page', ...READ_ONLY }
		},
		async ({ slug }) => {
			try {
				const pageSlug = slug.startsWith(DOC_URI_PREFIX)
					? slug.slice(DOC_URI_PREFIX.length)
					: slug.replace(/\.md$/, '');
				const page = pagesBySlug.get(pageSlug);
				if (!page) return failure(TEXT_UNKNOWN_SLUG);
				const { text, truncated } = capUtf8(page.text, MAX_PAGE_BYTES);
				return {
					content: [{ type: 'text', text: stripControls(text) }],
					structuredContent: {
						slug: page.slug,
						title: page.title,
						uri: docUri(page.slug),
						mimeType: 'text/markdown' as const,
						text,
						truncated
					}
				};
			} catch {
				return failure(TEXT_FAILED);
			}
		}
	);

	if (workspace)
		registerManagementTools(server, workspace.token, workspace.origin, workspace.transport);

	registerPublicResourceHandlers(server.server);

	return server;
}
