import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	checkerKey,
	checkerProof,
	checkerTrigger,
	PROOF_HEADER,
	TRIGGER_HEADER
} from '../tools/release/canary-worker.mjs';
import { runChecker } from '../tools/release/checker.mjs';

// Move the clock instead of sleeping between attempts.
vi.mock('node:timers/promises', () => ({
	setTimeout: async (ms: number) => {
		vi.setSystemTime(Date.now() + ms);
	}
}));

const TOKEN = 'release-canary-token-0123456789abcdef';
const WORKSPACE = 'ws_fixture';
const VERSION = '0f6a2b4c-1d3e-4f50-8a9b-0c1d2e3f4a5b';
const ACCOUNT = '0'.repeat(32);
const NAME = `ts-kofra-mcp-releasecanary-checker-${'0'.repeat(24)}`;
const SCRIPT = `/accounts/${ACCOUNT}/workers/scripts/${NAME}`;
const RAY = '0123456789abcdef-AMS';
const HTML = 'text/html; charset=UTF-8';
const TEXT = 'text/plain; charset=UTF-8';

// The production log of December 23 kept only these opening lines of the page.
function errorPage(heading: string) {
	return `<!DOCTYPE html>
<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->
<!--[if IE 7]>    <html class="no-js ie7 oldie" lang="en-US"> <![endif]-->
<!--[if IE 8]>    <html class="no-js ie8 oldie" lang="en-US"> <![endif]-->
<!--[if gt IE 8]><!--> <html class="no-js" lang="en-US"> <!--<![endif]-->
<head><title>checker.fixture.workers.dev</title></head>
<body><h1>${heading}</h1><p>Your IP: 192.0.2.7</p></body></html>`;
}

const numbered = (code: number) =>
	errorPage(`<span data-translate="error">Error</span>\n<span>${code}</span>`);
const labelled = (code: number) =>
	errorPage(`<span>Failed</span><span class="code-label">Error code ${code}</span>`);

function cloudflare(status: number, body: string, type = HTML, ray = RAY) {
	return () => new Response(body, { status, headers: { 'Content-Type': type, 'cf-ray': ray } });
}

let logged: string[];

beforeEach(() => {
	logged = [];
	vi.setSystemTime(Date.parse('2026-06-01T00:00:00Z'));
	vi.spyOn(console, 'log').mockImplementation((line) => void logged.push(String(line)));
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

// Answers each attempt with the next reply. After the last one the checker returns its signed proof.
async function run(replies: (() => Response)[]) {
	let bindings: Record<string, string> = {};
	let attempts = 0;
	const api = vi.fn(async (path: string, init?: { method?: string; body?: FormData }) => {
		if (path.endsWith('/workers/subdomain')) return { subdomain: 'fixture' };
		if (path.endsWith('/subdomain')) return { enabled: true, previews_enabled: false };
		if (init?.method === 'PUT') {
			const metadata = JSON.parse(String(init.body?.get('metadata')));
			bindings = Object.fromEntries(
				metadata.bindings.map(({ name, text }: { name: string; text: string }) => [name, text])
			);
		}
		return null;
	});
	const fetch = async (_url: string, init: RequestInit) => {
		const next = replies[attempts++];
		if (next) return next();
		const key = await checkerKey(String(bindings.CHECKER_KEY));
		expect(new Headers(init.headers).get(TRIGGER_HEADER)).toBe(await checkerTrigger(key));
		return new Response(null, {
			status: 204,
			headers: { [PROOF_HEADER]: await checkerProof(key, VERSION) }
		});
	};
	const error = await runChecker({
		api,
		account: ACCOUNT,
		worker: 'release-target',
		name: NAME,
		compatibility_date: '2026-11-19',
		version: VERSION,
		token: TOKEN,
		workspace: WORKSPACE,
		fetch: fetch as unknown as typeof globalThis.fetch
	}).then(
		() => '',
		(reason: Error) => reason.message
	);
	expect(api.mock.calls.slice(-2)).toEqual([
		[SCRIPT, { method: 'DELETE', allowMissingWorker: true }],
		[`${SCRIPT}/settings`, { allowMissingWorker: true }]
	]);
	for (const line of [error, ...logged]) {
		expect(line).toMatch(/^[\x20-\x7e]*$/);
		expect(line).not.toMatch(/[<>]|192\.0\.2\.7/);
		expect(line).not.toContain(TOKEN);
		expect(line).not.toContain(WORKSPACE);
	}
	return { error, attempts };
}

const FAILED = 'Private canary failed or returned no signed success proof';

describe('release checker replies', () => {
	it.each([
		['a numbered error page', cloudflare(500, numbered(1101)), 'Cloudflare error 1101'],
		['a labelled error page', cloudflare(522, labelled(522)), 'Cloudflare error 522']
	])('fails at once on %s and logs what identifies it', async (_name, reply, code) => {
		const { status } = reply();
		expect(await run([reply])).toEqual({
			error: `${FAILED} (HTTP ${status}, cf-ray ${RAY}, ${code})`,
			attempts: 1
		});
	});

	it.each([
		['an error page', cloudflare(503, numbered(1105))],
		['plain text', cloudflare(503, 'error code: 1105', TEXT)]
	])('waits while Cloudflare reports 1105 as %s', async (_name, reply) => {
		expect(await run([cloudflare(404, 'error code: 1042', TEXT), reply])).toEqual({
			error: '',
			attempts: 3
		});
		expect(logged.slice(0, 2)).toEqual([
			`Waiting for the release checker to start serving (HTTP 404, cf-ray ${RAY}, Cloudflare error 1042).`,
			`Waiting for the release checker to start serving (HTTP 503, cf-ray ${RAY}, Cloudflare error 1105).`
		]);
	});

	it('stops waiting for 1105 after 90 seconds', async () => {
		const replies = Array.from({ length: 30 }, () => cloudflare(503, numbered(1105)));
		expect(await run(replies)).toEqual({
			error: `The release checker did not start serving (HTTP 503, cf-ray ${RAY}, Cloudflare error 1105)`,
			attempts: 19
		});
	});

	it.each([
		['a failed check', 500, 'The canary token has the wrong workspace', TEXT],
		['a failed check that names 1105', 500, 'error code: 1105', TEXT],
		['a 503 without a code', 503, 'Service Unavailable', TEXT],
		['another 503 code', 503, numbered(1102), HTML],
		['a longer 503 code', 503, 'error code: 11051', TEXT],
		['a 503 that names 1105 second', 503, 'error code: 1102 error code: 1105', TEXT],
		['a 503 with 1105 only in a comment', 503, '<!-- error code: 1105 --><p>Busy</p>', HTML],
		['a 503 with 1105 only in an attribute', 503, '<p title="error code: 1105">Busy</p>', HTML],
		['a refused client', 403, 'error code: 1010', TEXT],
		['an unsigned page', 200, numbered(1105), HTML]
	])('never retries %s', async (_name, status, body, type) => {
		const { error, attempts } = await run([cloudflare(status, body, type)]);
		expect(attempts).toBe(1);
		expect(error).toContain(FAILED);
		expect(error).toContain(`(HTTP ${status}, cf-ray ${RAY}`);
		if (type === TEXT) expect(error).toContain(`: ${body} (`);
	});

	it('fails at once when a failed check follows a startup reply', async () => {
		const { error, attempts } = await run([
			cloudflare(404, 'error code: 1042', TEXT),
			cloudflare(503, numbered(1105)),
			cloudflare(500, 'The canary token has the wrong workspace', TEXT)
		]);
		expect(attempts).toBe(3);
		expect(error).toContain(`${FAILED}: The canary token has the wrong workspace (HTTP 500`);
	});

	it('keeps the status when the body cannot be read and the ray is malformed', async () => {
		const broken = () =>
			new Response(
				new ReadableStream({
					start: (controller) => controller.error(new Error(`socket closed ${TOKEN}`))
				}),
				{ status: 502, headers: { 'cf-ray': '::warning::x' } }
			);
		expect(await run([broken])).toEqual({ error: `${FAILED} (HTTP 502)`, attempts: 1 });
	});
});
