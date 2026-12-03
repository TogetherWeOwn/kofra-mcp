// Release steps for the protected release workflow: `deploy` uploads the
// checked CI bundle in release-bundle/ and attaches the release hostname as a
// Workers Custom Domain; `smoke` checks the public routes anonymously and the
// workspace endpoint with the environment's test-fixture canary token.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
	appendFileSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const PRODUCTION_HOST = 'mcp.kofra.app';
const TARGETS = {
	production: { worker: 'kofra-mcp-docs', api: 'https://api.kofra.app' },
	staging: { worker: 'kofra-mcp-docs-staging', api: 'https://api-staging.kofra.app' }
};
const ZONE = 'kofra.app';
const BUNDLE = 'release-bundle';
const DOCS_TOOLS = ['docs_search', 'docs_read'];
const CANARY_SCOPES = ['buckets:read', 'usage:read'];
const DAY_MS = 86_400_000;
/** Larger smoke answers are refused unread. */
const MAX_SMOKE_BYTES = 1_000_000;
const VERSION_HEADER = 'Kofra-MCP-Version';
const VERSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A canary token closer than this to expiry fails the release, so it is rotated in time. */
const CANARY_MIN_LIFETIME_MS = 14 * DAY_MS;

class ReleaseError extends Error {}

function check(condition, message) {
	if (!condition) throw new ReleaseError(message);
}

/** The release target, its Worker, API origin and hostname. */
export function releaseSettings(env) {
	const target = env.TARGET;
	check(Object.hasOwn(TARGETS, target), 'Invalid release target');
	const host = env.MCP_HOST ?? '';
	check(/^[a-z0-9]+(?:-[a-z0-9]+)*\.kofra\.app$/.test(host), 'Missing or invalid MCP_HOST');
	check(
		(target === 'production') === (host === PRODUCTION_HOST),
		'Only the production release serves mcp.kofra.app'
	);
	return { target, host, ...TARGETS[target] };
}

/** Removes JSONC comments and trailing commas outside strings. */
export function parseJsonc(text) {
	let out = '';
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === '"') {
			const start = i;
			for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
			out += text.slice(start, i + 1);
		} else if (c === '/' && text[i + 1] === '/') {
			while (i < text.length && text[i] !== '\n') i++;
			out += '\n';
		} else if (c === '/' && text[i + 1] === '*') {
			i = text.indexOf('*/', i + 2) + 1;
			check(i > 0, 'Unterminated comment in wrangler.jsonc');
		} else out += c;
	}
	return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

/** The Wrangler configuration that uploads the CI bundle unchanged. */
export function releaseConfig(source, settings, files) {
	const content = files.filter((name) => /^[0-9a-f]{40}-content\.json$/.test(name));
	check(files.includes('index.js') && content.length === 1, 'The release bundle is incomplete');
	return {
		name: settings.worker,
		main: 'index.js',
		compatibility_date: source.compatibility_date,
		compatibility_flags: source.compatibility_flags,
		no_bundle: true,
		find_additional_modules: true,
		base_dir: '.',
		rules: [{ type: 'Text', globs: ['*-content.json'], fallthrough: false }],
		workers_dev: false,
		preview_urls: false,
		upload_source_maps: false,
		vars: { KOFRA_API_ORIGIN: settings.api },
		version_metadata: { binding: 'CF_VERSION_METADATA' },
		observability: { enabled: false }
	};
}

async function deploy(env) {
	const settings = releaseSettings(env);
	const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = env;
	check(account && token, 'Missing Cloudflare deployment credentials');
	async function api(path, method = 'GET', body) {
		const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
			method,
			redirect: 'error',
			headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
			body: body && JSON.stringify(body),
			signal: AbortSignal.timeout(15_000)
		});
		const info = await response.json();
		if (!response.ok || !info.success) {
			const codes = (info.errors ?? [])
				.map(({ code }) => code)
				.filter((code) => Number.isSafeInteger(code))
				.join(', ');
			throw new ReleaseError(`Cloudflare API returned HTTP ${response.status} (codes: ${codes})`);
		}
		return info.result;
	}

	const files = readdirSync(BUNDLE);
	const source = parseJsonc(readFileSync('wrangler.jsonc', 'utf8'));
	const config = releaseConfig(source, settings, files);
	const digest = createHash('sha256')
		.update(readFileSync(join(BUNDLE, 'index.js')))
		.digest('hex');
	console.log(`Deploying ${settings.worker} (index.js sha256 ${digest}) to ${settings.host}`);

	const domainsPath = `/accounts/${account}/workers/domains`;
	const existing = (await api(`${domainsPath}?hostname=${settings.host}`)).filter(
		(entry) => entry.hostname === settings.host
	);
	check(existing.length <= 1, 'Unexpected Custom Domain records');
	const zones = await api(`/zones?name=${ZONE}&status=active&account.id=${account}`);
	check(zones.length === 1, 'Expected one active kofra.app zone in the deployment account');
	const zone = zones[0].id;
	// A Workers Route matching the hostname would run before the Custom Domain's Worker and
	// see the canary bearer, so any match, wildcards included, stops the release.
	const checkRoutes = async () => {
		const routes = await api(`/zones/${zone}/workers/routes`);
		check(
			!routes.some(({ pattern }) => routeMatchesHost(pattern, settings.host)),
			'A Workers Route matches the release hostname'
		);
	};
	await checkRoutes();
	if (existing.length) {
		check(existing[0].service === settings.worker, 'The hostname belongs to another Worker');
	} else {
		// A wildcard record answers for every name without its own record.
		for (const name of [settings.host, `*.${ZONE}`]) {
			const records = await api(`/zones/${zone}/dns_records?name.exact=${name}`);
			check(
				!records.some(({ type }) => ['A', 'AAAA', 'CNAME', 'NS'].includes(type)),
				'An existing DNS record serves the release hostname'
			);
		}
	}

	const configPath = join(BUNDLE, 'wrangler.release.json');
	writeFileSync(configPath, JSON.stringify(config, null, '\t'));
	// Wrangler's own output and debug log can quote request paths and upstream errors, so
	// both stay off the job log and the runner's disk.
	const logs = mkdtempSync(join(tmpdir(), 'wrangler-'));
	let result;
	let uploaded;
	try {
		result = spawnSync('pnpm', ['exec', 'wrangler', 'deploy', '--config', configPath], {
			stdio: ['ignore', 'ignore', 'ignore'],
			env: {
				...env,
				WRANGLER_LOG: 'none',
				WRANGLER_WRITE_LOGS: 'false',
				WRANGLER_LOG_PATH: logs,
				WRANGLER_OUTPUT_FILE_PATH: join(logs, 'output.json')
			},
			timeout: 180_000
		});
		if (result.status === 0)
			uploaded = deployedVersion(readFileSync(join(logs, 'output.json'), 'utf8'));
	} finally {
		rmSync(logs, { recursive: true, force: true });
	}
	check(result.status === 0, `Worker deploy failed (exit ${result.status ?? 'unavailable'})`);
	check(uploaded, 'Wrangler did not report the deployed version');
	const deployments = await api(
		`/accounts/${account}/workers/scripts/${settings.worker}/deployments`
	);
	const versions = deployments.deployments?.[0]?.versions ?? [];
	check(
		versions.length === 1 && versions[0].percentage === 100 && versions[0].version_id === uploaded,
		'The active deployment is not the uploaded version at 100%'
	);
	const version = uploaded;

	await api(domainsPath, 'PUT', {
		hostname: settings.host,
		service: settings.worker,
		zone_id: zone,
		enabled: true,
		previews_enabled: false
	});
	const attached = (await api(`${domainsPath}?hostname=${settings.host}`)).filter(
		(entry) => entry.hostname === settings.host
	);
	check(
		attached.length === 1 &&
			attached[0].service === settings.worker &&
			attached[0].enabled === true &&
			attached[0].previews_enabled === false,
		'The Custom Domain readback did not show the release Worker without previews'
	);
	// Again right before the smoke sends the canary bearer.
	await checkRoutes();
	const subdomain = await api(`/accounts/${account}/workers/scripts/${settings.worker}/subdomain`);
	check(
		subdomain.enabled === false && subdomain.previews_enabled === false,
		'The workers.dev route or its previews are still enabled'
	);
	console.log(
		`Version ${version} of ${settings.worker} serves ${settings.host}; workers.dev is off.`
	);
	if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `version=${version}\n`);
}

/** The version ID from Wrangler's structured output (one JSON entry per line). */
export function deployedVersion(output) {
	const ids = output
		.split('\n')
		.filter((line) => line.trim())
		.map((line) => JSON.parse(line))
		.filter((entry) => entry.type === 'deploy')
		.map((entry) => entry.version_id);
	return ids.length === 1 && VERSION_ID.test(ids[0]) ? ids[0] : undefined;
}

/** Whether a Workers Route pattern (`host/path`, optional leading `*`) can match the host. */
export function routeMatchesHost(pattern, host) {
	const hostPart = String(pattern)
		.replace(/^https?:\/\//i, '')
		.split('/', 1)[0]
		.toLowerCase();
	if (hostPart.startsWith('*')) return host.endsWith(hostPart.slice(1));
	return hostPart === host;
}

/** Reads at most MAX_SMOKE_BYTES of a response body as text. */
async function readCapped(response) {
	const declared = Number(response.headers.get('Content-Length'));
	if (declared > MAX_SMOKE_BYTES) {
		await response.body?.cancel();
		throw new ReleaseError('A smoke response exceeded the size limit');
	}
	if (!response.body) return '';
	const reader = response.body.getReader();
	const chunks = [];
	let bytes = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		bytes += value.byteLength;
		if (bytes > MAX_SMOKE_BYTES) {
			await reader.cancel();
			throw new ReleaseError('A smoke response exceeded the size limit');
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks).toString('utf8');
}

/**
 * Reads the JSON-RPC response with the given id from a JSON or SSE answer. SSE events are
 * parsed as they arrive (data lines joined), so a stream left open after the reply is fine.
 */
export async function readMcpReply(response, id) {
	if (!(response.headers.get('Content-Type') ?? '').startsWith('text/event-stream')) {
		return JSON.parse((await readCapped(response)) || 'null');
	}
	check(response.body, 'An SSE answer had no body');
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = '';
	let bytes = 0;
	let afterCR = false;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (value) {
				bytes += value.byteLength;
				check(bytes <= MAX_SMOKE_BYTES, 'A smoke response exceeded the size limit');
			}
			let chunk = decoder.decode(value, { stream: !done });
			// A CR ends a line at once; an LF that follows it in the next chunk is the same break.
			if (afterCR && chunk.startsWith('\n')) chunk = chunk.slice(1);
			if (chunk) afterCR = chunk.endsWith('\r');
			let text = buffer + chunk.replace(/\r\n?/g, '\n');
			// Dispatch only events completed by a blank line.
			let end;
			while ((end = text.indexOf('\n\n')) >= 0) {
				const event = text.slice(0, end);
				text = text.slice(end + 2);
				const data = event
					.split('\n')
					.filter((line) => line.startsWith('data:'))
					.map((line) => line.slice(line.startsWith('data: ') ? 6 : 5))
					.join('\n');
				if (!data) continue;
				const message = JSON.parse(data);
				if (message?.id === id) return message;
			}
			buffer = text;
			if (done) return null;
		}
	} finally {
		await reader.cancel().catch(() => {});
	}
}

/** A minimal Streamable HTTP MCP client: one JSON-RPC exchange per POST. */
function mcpClient(base, route, fetch, authorization) {
	let id = 0;
	let session;
	async function rpc(method, params, notify = false) {
		const headers = {
			'Content-Type': 'application/json',
			Accept: 'application/json, text/event-stream',
			'Mcp-Protocol-Version': '2025-06-18'
		};
		if (authorization) headers.Authorization = authorization;
		if (session) headers['Mcp-Session-Id'] = session;
		const message = { jsonrpc: '2.0', method, params };
		if (!notify) message.id = ++id;
		const response = await fetch(new URL(route, base), {
			method: 'POST',
			headers,
			body: JSON.stringify(message),
			redirect: 'manual',
			signal: AbortSignal.timeout(20_000)
		});
		check(response.ok, `${route} ${method} returned HTTP ${response.status}`);
		session = response.headers.get('Mcp-Session-Id') ?? session;
		if (notify) {
			await response.body?.cancel();
			return undefined;
		}
		const reply = await readMcpReply(response, message.id);
		check(reply?.id === message.id && !reply.error, `${route} ${method} returned an error`);
		return reply.result;
	}
	return {
		async connect() {
			const init = await rpc('initialize', {
				protocolVersion: '2025-06-18',
				capabilities: {},
				clientInfo: { name: 'kofra-mcp-release-smoke', version: '1.0.0' }
			});
			check(
				init?.serverInfo && init.protocolVersion === '2025-06-18',
				`${route} did not initialize with the requested protocol version`
			);
			await rpc('notifications/initialized', {}, true);
		},
		async tools() {
			return (await rpc('tools/list', {})).tools.map((tool) => tool.name);
		},
		async call(name, args = {}) {
			const result = await rpc('tools/call', { name, arguments: args });
			const text = result.content?.find((item) => item.type === 'text')?.text ?? '';
			return { error: result.isError === true, text };
		}
	};
}

function sameSet(a, b) {
	return a.length === b.length && [...a].sort().join() === [...b].sort().join();
}

export async function smoke(env, fetch = globalThis.fetch) {
	const settings = releaseSettings(env);
	const base = `https://${settings.host}`;
	const version = env.RELEASE_VERSION ?? '';
	check(VERSION_ID.test(version), 'RELEASE_VERSION is missing or invalid');
	const fromRelease = (response) => response.headers.get(VERSION_HEADER) === version;
	// Every answer the smoke relies on must come from the version this run deployed.
	const edge = async (input, init) => {
		const response = await fetch(input, init);
		if (!fromRelease(response)) {
			await response.body?.cancel();
			throw new ReleaseError('A response came from another Worker version');
		}
		return response;
	};
	const request = (path, init = {}) =>
		fetch(new URL(path, base), {
			redirect: 'manual',
			signal: AbortSignal.timeout(15_000),
			...init,
			headers: { 'Cache-Control': 'no-cache', ...init.headers }
		});

	const get = async (path, init) => {
		const response = await request(path, init);
		if (!fromRelease(response)) {
			await response.body?.cancel();
			throw new ReleaseError('A response came from another Worker version');
		}
		return response;
	};

	// A new Custom Domain needs a few minutes for DNS and its certificate, and an earlier
	// version can answer for a few seconds after an upload.
	const deadline = Date.now() + Number(env.SMOKE_WAIT_MS ?? 480_000);
	for (;;) {
		try {
			const index = await request('/');
			const ready = index.status === 200 && fromRelease(index);
			const text = await readCapped(index);
			if (ready && text.includes('Workspace MCP: /mcp')) break;
		} catch {
			// Not reachable yet.
		}
		check(Date.now() < deadline, `${settings.host} did not start serving the Worker`);
		await delay(10_000);
	}

	const llms = await get('/llms.txt');
	check(llms.status === 200, '/llms.txt did not return 200');
	check(llms.headers.get('X-Robots-Tag') === 'noindex', '/llms.txt lacks the noindex header');
	check((await readCapped(llms)).includes(base), '/llms.txt does not name the release origin');
	const discovery = await get('/.well-known/mcp.json');
	check(discovery.status === 200, '/.well-known/mcp.json did not return 200');
	JSON.parse(await readCapped(discovery));
	const refused = await get('/docs', {
		method: 'POST',
		headers: { Origin: 'https://origin.invalid', 'Content-Type': 'application/json' },
		body: '{}'
	});
	check(refused.status === 403, 'A foreign browser Origin was not refused');
	await refused.body?.cancel();
	console.log('Public routes: index, llms.txt (noindex), discovery and Origin refusal checked.');

	const docs = mcpClient(base, '/docs', edge);
	await docs.connect();
	check(sameSet(await docs.tools(), DOCS_TOOLS), '/docs listed unexpected tools');
	const search = await docs.call('docs_search', { query: 'buckets' });
	check(!search.error && search.text.length > 0, 'docs_search failed');
	const anonymous = mcpClient(base, '/mcp', edge);
	await anonymous.connect();
	check(sameSet(await anonymous.tools(), DOCS_TOOLS), '/mcp exposed workspace tools anonymously');
	console.log('Anonymous MCP: /docs search works; /mcp lists only the documentation tools.');

	const rejected = mcpClient(base, '/mcp', edge, 'Bearer release-smoke-invalid-token-000000');
	await rejected.connect();
	const unknown = await rejected.call('whoami');
	check(
		unknown.error && unknown.text.startsWith('unauthenticated:'),
		'An invalid bearer was not refused as unauthenticated'
	);

	const token = env.MCP_CANARY_TOKEN ?? '';
	const workspace = env.MCP_CANARY_WORKSPACE ?? '';
	check(/^[A-Za-z0-9._~+/-]{24,512}$/.test(token), 'MCP_CANARY_TOKEN is missing or invalid');
	check(/^[A-Za-z0-9_]{4,64}$/.test(workspace), 'MCP_CANARY_WORKSPACE is missing or invalid');
	const canary = mcpClient(base, '/mcp', edge, `Bearer ${token}`);
	await canary.connect();
	const tools = await canary.tools();
	check(
		DOCS_TOOLS.every((name) => tools.includes(name)) &&
			['whoami', 'buckets_list', 'usage_get', 'keys_list'].every((name) => tools.includes(name)),
		'/mcp did not list the workspace tools for the canary token'
	);
	const who = await canary.call('whoami');
	check(!who.error, 'The canary token was not accepted');
	const info = JSON.parse(who.text);
	check(info.workspace_id === workspace, 'The canary token belongs to another workspace');
	check(sameSet(info.scopes ?? [], CANARY_SCOPES), 'The canary token scope is not read-only');
	// A bucket-restricted token would see an empty page in a workspace that has buckets.
	check(info.buckets === null, 'The canary token is restricted to some buckets');
	const expires = Date.parse(info.expires_at ?? '');
	check(
		Number.isFinite(expires) && expires - Date.now() > CANARY_MIN_LIFETIME_MS,
		'The canary token expires within 14 days; rotate it'
	);
	const buckets = await canary.call('buckets_list', { limit: 1 });
	check(!buckets.error, 'The canary bucket read failed');
	const page = JSON.parse(buckets.text);
	check(page.data?.length === 0 && page.next_cursor === null, 'The canary workspace is not empty');
	const today = new Date().toISOString().slice(0, 10);
	const usage = await canary.call('usage_get', { start_date: today, end_date: today });
	check(!usage.error, 'The canary usage read failed');
	const keys = await canary.call('keys_list');
	check(
		keys.error && keys.text.startsWith('insufficient_scope:'),
		'An out-of-scope workspace call was not refused for its scope'
	);
	for (const item of [who, buckets, usage, keys]) {
		check(!item.text.includes(token), 'A tool result echoed the bearer token');
	}
	const days = Math.floor((expires - Date.now()) / DAY_MS);
	console.log(
		`Canary: whoami, bucket and usage reads succeeded on the fixture workspace; ` +
			`out-of-scope keys call refused; invalid bearer refused; token valid ${days} more days.`
	);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const command = process.argv[2];
		if (command === 'deploy') await deploy(process.env);
		else if (command === 'smoke') await smoke(process.env);
		else throw new ReleaseError('Usage: mcp-release.mjs deploy|smoke');
	} catch (error) {
		// Network and parser errors can quote URLs, headers or response data.
		console.error(error instanceof ReleaseError ? error.message : 'Release step failed');
		process.exitCode = 1;
	}
}
