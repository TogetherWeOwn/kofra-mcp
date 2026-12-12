import { checkCanary, ReleaseError } from './smoke-checks.mjs';

export const TRIGGER_PATH = '/check';
export const TRIGGER_HEADER = 'X-Canary-Trigger';
export const PROOF_HEADER = 'X-Canary-Proof';
const TRIGGER_CONTEXT = 'kofra-mcp-canary:run';
const PROOF_CONTEXT = 'kofra-mcp-canary:passed';
const encoder = new TextEncoder();
const decode = (value) => Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
const encode = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer)));

export function checkerKey(key) {
	return crypto.subtle.importKey('raw', decode(key), { name: 'HMAC', hash: 'SHA-256' }, false, [
		'sign',
		'verify'
	]);
}

export async function checkerTrigger(key) {
	return encode(await crypto.subtle.sign('HMAC', key, encoder.encode(TRIGGER_CONTEXT)));
}

export async function checkerProof(key, version) {
	return encode(
		await crypto.subtle.sign('HMAC', key, encoder.encode(`${PROOF_CONTEXT}:${version}`))
	);
}

function reply(status, headers, body = null) {
	return new Response(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

export default {
	async fetch(request, env) {
		const trigger = request.headers.get(TRIGGER_HEADER) ?? '';
		if (
			request.method !== 'POST' ||
			new URL(request.url).pathname !== TRIGGER_PATH ||
			!(Date.now() < Number(env.CHECKER_EXPIRES_AT)) ||
			!/^[A-Za-z0-9+/]{43}=$/.test(trigger)
		)
			return reply(404);

		let key;
		try {
			key = await checkerKey(env.CHECKER_KEY);
			if (
				!(await crypto.subtle.verify('HMAC', key, decode(trigger), encoder.encode(TRIGGER_CONTEXT)))
			)
				return reply(404);
		} catch {
			return reply(500);
		}

		try {
			await checkCanary(
				{
					token: env.MCP_CANARY_TOKEN,
					workspace: env.MCP_CANARY_WORKSPACE,
					version: env.RELEASE_VERSION
				},
				(input, init) => env.RELEASE_WORKER.fetch(new Request(input, init))
			);
			return reply(204, { [PROOF_HEADER]: await checkerProof(key, env.RELEASE_VERSION) });
		} catch (error) {
			// Only the signed trigger reaches this, but CI prints the reason in a public log. Release
			// checks fail with fixed messages; other errors can quote API replies, so name none of them.
			const reason =
				error instanceof ReleaseError ? error.message : 'The release checks failed unexpectedly';
			return reply(500, { 'Content-Type': 'text/plain; charset=utf-8' }, reason);
		}
	}
};
