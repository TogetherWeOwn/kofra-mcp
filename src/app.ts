// The Worker's routing, headers and Origin policy. Kept out of src/index.ts
// because the runtime treats every named export of the main module as an
// entrypoint, so constants exported from there stop the Worker loading.
import { localhostAllowedOrigins } from '@modelcontextprotocol/server';
import { createMcpHandler } from 'agents/mcp/server';
import { content, pagesBySlug } from './content';
import { apiOrigin, bearerToken } from './management';
import { withRequestTelemetry, REQUEST_ID_HEADER } from './observability';
import { privateApi } from './private-api';
import { createServer } from './server';

const DOCS_ROUTE = '/docs';
const MANAGEMENT_ROUTE = '/mcp';

/** Header value that keeps every response out of search indexes. */
export const ROBOTS_HEADER_VALUE = 'noindex';

/**
 * Browser origins allowed to call the MCP endpoint, compared as whole
 * origins (scheme, host and port), so plain http or another port on an
 * allow-listed host is refused. Requests without an Origin (non-browser MCP
 * clients) are always allowed.
 */
export const ALLOWED_ORIGINS: ReadonlySet<string> = new Set([
	'https://kofra.app',
	'https://www.kofra.app',
	'https://console.kofra.app',
	'https://mcp.kofra.app'
]);

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Local origins (any scheme of http/https and any port) are accepted only
 * when the server itself is reached on a local host, so browser-based MCP
 * inspectors work in development while a deployed Worker refuses them.
 */
function isLocalOrigin(origin: URL): boolean {
	return (
		(origin.protocol === 'http:' || origin.protocol === 'https:') &&
		LOCAL_HOSTNAMES.has(origin.hostname)
	);
}

/** The accepted Origin, null when there is none, or false when it is refused. */
export function acceptedOrigin(request: Request, url: URL): string | null | false {
	const raw = request.headers.get('Origin');
	if (raw === null) return null;
	if (ALLOWED_ORIGINS.has(raw)) return raw;
	let origin: URL;
	try {
		origin = new URL(raw);
	} catch {
		return false;
	}
	// Only a serialised origin is accepted: no path, credentials or trailing dot tricks.
	if (origin.origin !== raw) return false;
	if (isLocalOrigin(origin) && LOCAL_HOSTNAMES.has(url.hostname)) return raw;
	return false;
}

// The SDK's own hostname check stays on as a second layer behind
// acceptedOrigin(). Its CORS headers are off: they carry one fixed origin per
// handler, while this Worker echoes the origin it accepted.
const mcpOptions = {
	allowedOriginHostnames: [
		...localhostAllowedOrigins(),
		...[...ALLOWED_ORIGINS].map((o) => new URL(o).hostname)
	],
	corsOptions: false as const
};
const docsMcp = createMcpHandler(() => createServer(), { ...mcpOptions, route: DOCS_ROUTE });
const anonymousMcp = createMcpHandler(() => createServer(), {
	...mcpOptions,
	route: MANAGEMENT_ROUTE
});

const CORS_HEADERS = {
	'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
	'Access-Control-Allow-Headers':
		'Content-Type, Accept, Authorization, Last-Event-ID, Mcp-Session-Id, Mcp-Protocol-Version, Mcp-Method, Mcp-Name',
	'Access-Control-Expose-Headers': `Mcp-Session-Id, Mcp-Protocol-Version, ${REQUEST_ID_HEADER}`,
	'Access-Control-Max-Age': '86400'
};

const PUBLIC_CACHE = 'public, max-age=3600';
const NO_STORE = 'no-store';
const NOT_FOUND = 'Not found\n';

/** Only a successful static answer may be cached; anything else is no-store. */
function text(body: string | null, type: string, status = 200, extra: HeadersInit = {}): Response {
	return new Response(body, {
		status,
		headers: {
			'Content-Type': `${type}; charset=utf-8`,
			'Cache-Control': status === 200 ? PUBLIC_CACHE : NO_STORE,
			'X-Content-Type-Options': 'nosniff',
			...extra
		}
	});
}

const notFound = () => text(NOT_FOUND, 'text/plain', 404);

/** Discovery files name the production origin; a preview serves its own. */
function rebase(body: string, origin: string): string {
	return origin === content.publicBase ? body : body.replaceAll(content.publicBase, origin);
}

const INDEX_TEXT =
	'Kofra MCP server.\n\n' +
	'Documentation MCP: /docs\n' +
	'Workspace MCP: /mcp\n' +
	'Pages as Markdown: /llms.txt\n' +
	'MCP discovery: /.well-known/mcp.json\n';

function staticRoute(method: string, url: URL): Response | undefined {
	const path = url.pathname;
	let body: string;
	let type = 'text/plain';
	let status = 200;
	let rebaseLinks = false;
	if (path === '/') body = INDEX_TEXT;
	else if (path === '/robots.txt') body = content.discovery.robotsTxt;
	else if (path === '/llms.txt') {
		body = content.discovery.llmsTxt;
		type = 'text/markdown';
		rebaseLinks = true;
	} else if (path === '/.well-known/mcp.json') {
		body = content.discovery.mcpJson;
		type = 'application/json';
		rebaseLinks = true;
	} else if (path.startsWith(`${DOCS_ROUTE}/`) && path.endsWith('.md')) {
		const page = pagesBySlug.get(path.slice(DOCS_ROUTE.length + 1, -'.md'.length));
		if (page) {
			body = page.text;
			type = 'text/markdown';
		} else {
			body = NOT_FOUND;
			status = 404;
		}
	} else return undefined;

	if (method === 'HEAD') return text(null, type, status);
	if (method !== 'GET')
		return text('Method not allowed\n', 'text/plain', 405, { Allow: 'GET, HEAD' });
	return text(rebaseLinks ? rebase(body, url.origin) : body, type, status);
}

type RouteReply = {
	response: Response;
	// Undefined for static responses and rejected origins, null for non-browser MCP callers.
	mcpOrigin?: string | null;
};

async function route(
	request: Request,
	url: URL,
	env: Env,
	ctx: ExecutionContext
): Promise<RouteReply> {
	if (url.pathname === DOCS_ROUTE || url.pathname === MANAGEMENT_ROUTE) {
		const origin = acceptedOrigin(request, url);
		if (origin === false)
			return { response: text('Forbidden: Origin not allowed\n', 'text/plain', 403) };
		if (request.method === 'OPTIONS')
			return { response: new Response(null, { status: 204 }), mcpOrigin: origin };
		let mcp = docsMcp;
		if (url.pathname === MANAGEMENT_ROUTE) {
			const api = apiOrigin(env);
			// A deployment naming an unknown API origin serves no workspace tools.
			if (!api)
				return {
					response: text('Service unavailable\n', 'text/plain', 503),
					mcpOrigin: origin
				};
			const token = bearerToken(request);
			mcp = anonymousMcp;
			if (token) {
				const version = versionId(env);
				if (!env.PRIVATE_API || !version)
					return {
						response: text('Service unavailable\n', 'text/plain', 503),
						mcpOrigin: origin
					};
				const transport = privateApi(env.PRIVATE_API, version, api);
				mcp = createMcpHandler(() => createServer({ token, origin: api, transport }), {
					...mcpOptions,
					route: MANAGEMENT_ROUTE
				});
			}
		}
		return { response: await mcp(request, env, ctx), mcpOrigin: origin };
	}
	return { response: staticRoute(request.method, url) ?? notFound() };
}

/** Names the deployed Worker version, so a release smoke can tell it is testing the new one. */
export const VERSION_HEADER = 'Kofra-MCP-Version';

/** The version ID from a version_metadata binding named CF_VERSION_METADATA, if any. */
function versionId(env: unknown): string | undefined {
	const id =
		typeof env === 'object' && env !== null
			? (env as { CF_VERSION_METADATA?: { id?: unknown } }).CF_VERSION_METADATA?.id
			: undefined;
	return typeof id === 'string' && /^[0-9a-f-]{1,64}$/.test(id) ? id : undefined;
}

/** Copy potentially immutable handler headers once, keeping the original body stream. */
function finalizeResponse(
	{ response, mcpOrigin }: RouteReply,
	requestId: string,
	version?: string
) {
	const result = new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers
	});
	const { headers } = result;
	if (mcpOrigin !== undefined) {
		headers.set('Cache-Control', NO_STORE);
		headers.append('Vary', 'Origin, Authorization');
		if (mcpOrigin !== null) {
			headers.set('Access-Control-Allow-Origin', mcpOrigin);
			for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
		}
	}
	headers.set(REQUEST_ID_HEADER, requestId);
	headers.set('X-Robots-Tag', ROBOTS_HEADER_VALUE);
	if (version) headers.set(VERSION_HEADER, version);
	if (response.status >= 400) headers.set('Cache-Control', NO_STORE);
	return result;
}

/** The Worker's fetch handler; src/index.ts exports it as the default. */
export const handler = {
	async fetch(request, env, ctx): Promise<Response> {
		const url = new URL(request.url);
		const { pathname } = url;
		const label = pathname === DOCS_ROUTE || pathname === MANAGEMENT_ROUTE ? pathname : 'public';
		return withRequestTelemetry(request, ctx, label, async (requestId) => {
			let reply: RouteReply;
			try {
				reply = await route(request, url, env, ctx);
			} catch {
				reply = { response: text('Internal error\n', 'text/plain', 500) };
			}
			return finalizeResponse(reply, requestId, versionId(env));
		});
	}
} satisfies ExportedHandler<Env>;
