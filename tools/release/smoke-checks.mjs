export const DOCS_TOOLS = ['docs_search', 'docs_read'];
const CANARY_SCOPES = ['buckets:read', 'usage:read'];
const DAY_MS = 86_400_000;
const MAX_SMOKE_BYTES = 1_000_000;
const MAX_TIMER_MS = 2_147_483_647;
const VERSION_HEADER = 'Kofra-MCP-Version';
export const VERSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CANARY_MIN_LIFETIME_MS = 14 * DAY_MS;

export class ReleaseError extends Error {}

export function check(condition, message) {
	if (!condition) throw new ReleaseError(message);
}

function cancelBody(response) {
	try {
		Promise.resolve(response.body?.cancel()).catch(() => {});
	} catch {}
}

export async function readCapped(response) {
	const declared = Number(response.headers.get('Content-Length'));
	if (declared > MAX_SMOKE_BYTES) {
		cancelBody(response);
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
			reader.releaseLock();
			cancelBody(response);
			throw new ReleaseError('A smoke response exceeded the size limit');
		}
		chunks.push(value);
	}
	const data = new Uint8Array(bytes);
	let offset = 0;
	for (const chunk of chunks) {
		data.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(data);
}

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
		reader.releaseLock();
		cancelBody(response);
	}
}

export function mcpClient(base, route, fetch, authorization) {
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
			redirect: 'manual'
		});
		if (!response.ok) {
			cancelBody(response);
			throw new ReleaseError(`${route} ${method} returned HTTP ${response.status}`);
		}
		session = response.headers.get('Mcp-Session-Id') ?? session;
		if (notify) {
			cancelBody(response);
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

export function sameSet(a, b) {
	return a.length === b.length && [...a].sort().join() === [...b].sort().join();
}

export function fromRelease(response, version) {
	return response.headers.get(VERSION_HEADER) === version;
}

// A new version reaches the edge gradually, so an earlier one can still answer some requests
// after the release first serves. Resend those, each attempt with its own timeout. Attempts are
// counted rather than timed because the canary also runs in a Worker.
export function versionedFetch(
	fetch,
	version,
	{ attempts = 30, pauseMs = 2_000, timeoutMs = 20_000 } = {}
) {
	check(VERSION_ID.test(version), 'RELEASE_VERSION is missing or invalid');
	check(
		Number.isSafeInteger(attempts) && attempts >= 1,
		'Retry attempts must be a positive integer'
	);
	check(
		Number.isInteger(pauseMs) && pauseMs >= 0 && pauseMs <= MAX_TIMER_MS,
		`Retry pause must be an integer between 0 and ${MAX_TIMER_MS}`
	);
	check(
		Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= MAX_TIMER_MS,
		`Retry timeout must be an integer between 1 and ${MAX_TIMER_MS}`
	);
	return async (input, init = {}) => {
		for (let attempt = 1; ; attempt++) {
			const response = await fetch(input, { ...init, signal: AbortSignal.timeout(timeoutMs) });
			if (fromRelease(response, version)) {
				if (!VERSION_ID.test(response.headers.get('Kofra-Request-Id') ?? '')) {
					cancelBody(response);
					throw new ReleaseError('A release response had no valid Kofra-Request-Id');
				}
				return response;
			}
			cancelBody(response);
			check(attempt < attempts, 'A response came from another Worker version');
			await new Promise((resolve) => setTimeout(resolve, pauseMs));
		}
	};
}

export function validateFixture(token, workspace) {
	check(
		typeof token === 'string' && /^[A-Za-z0-9._~+/-]{24,512}$/.test(token),
		'MCP_CANARY_TOKEN is missing or invalid'
	);
	check(
		typeof workspace === 'string' && /^[A-Za-z0-9_]{4,64}$/.test(workspace),
		'MCP_CANARY_WORKSPACE is missing or invalid'
	);
}

const BINDING_ORIGIN = 'https://kofra-mcp.invalid';

export async function checkCanary({ token, workspace, version }, fetchBound, settle) {
	validateFixture(token, workspace);
	const edge = versionedFetch(fetchBound, version, settle);
	const rejected = mcpClient(
		BINDING_ORIGIN,
		'/mcp',
		edge,
		'Bearer release-smoke-invalid-token-000000'
	);
	await rejected.connect();
	const unknown = await rejected.call('whoami');
	check(
		unknown.error && unknown.text.startsWith('unauthenticated:'),
		'An invalid bearer was not refused as unauthenticated'
	);

	const canary = mcpClient(BINDING_ORIGIN, '/mcp', edge, `Bearer ${token}`);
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
	const currentUsage = await canary.call('usage_current');
	check(!currentUsage.error, 'The canary current usage read failed');
	const { as_of, upload_24h } = JSON.parse(currentUsage.text);
	check(
		Number.isFinite(Date.parse(as_of)) && Number.isFinite(Date.parse(upload_24h?.resets_at)),
		'The canary current usage snapshot is incomplete'
	);
	const keys = await canary.call('keys_list');
	check(
		keys.error && keys.text.startsWith('insufficient_scope:'),
		'An out-of-scope workspace call was not refused for its scope'
	);
	for (const item of [who, buckets, usage, currentUsage, keys]) {
		check(!item.text.includes(token), 'A tool result echoed the bearer token');
	}
}
