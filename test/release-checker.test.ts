import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	checkerKey,
	checkerProof,
	checkerTrigger,
	PROOF_HEADER,
	TRIGGER_HEADER
} from '../tools/release/canary-worker.mjs';
import { deleteChecker, runChecker } from '../tools/release/checker.mjs';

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

const PROBLEM = 'application/problem+json; charset=utf-8';

// Cloudflare's own error page, shortened. The production log of December 23 kept its first lines.
function errorPage(code: number, extra = '') {
	return `<!DOCTYPE html>
<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->
<!--[if IE 7]>    <html class="no-js ie7 oldie" lang="en-US"> <![endif]-->
<!--[if IE 8]>    <html class="no-js ie8 oldie" lang="en-US"> <![endif]-->
<!--[if gt IE 8]><!--> <html class="no-js" lang="en-US"> <!--<![endif]-->
<head><title>Temporarily unavailable | checker.fixture.workers.dev | Cloudflare</title>${extra}</head>
<body><h1><span class="cf-error-type" data-translate="error">Error</span>
<span class="cf-error-code">${code}</span></h1><p>Your IP: 192.0.2.7</p></body></html>`;
}

function problem(code: number, fields: object = {}) {
	return JSON.stringify({
		title: `Error ${code}: Temporarily unavailable`,
		detail: 'An error occurred while the Worker script was processing this request.',
		error_code: code,
		zone: 'checker.fixture.workers.dev',
		cloudflare_error: true,
		...fields
	});
}

function cloudflare(status: number, body: string, type = PROBLEM) {
	return () => new Response(body, { status, headers: { 'Content-Type': type, 'cf-ray': RAY } });
}

let logged: string[];
let accepted: string | null;

beforeEach(() => {
	logged = [];
	accepted = null;
	vi.setSystemTime(Date.parse('2026-06-01T00:00:00Z'));
	vi.spyOn(console, 'log').mockImplementation((line) => void logged.push(String(line)));
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

// Answers each attempt with the next reply. After the last one the checker returns its signed proof.
async function run(replies: (() => Response)[]) {
	const secrets = [TOKEN, WORKSPACE];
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
			secrets.push(String(bindings.CHECKER_KEY));
		}
		return null;
	});
	const fetch = async (_url: string, init: RequestInit) => {
		accepted = new Headers(init.headers).get('Accept');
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
		for (const secret of secrets) expect(line).not.toContain(secret);
	}
	return { error, attempts };
}

const FAILED = 'Private canary failed or returned no signed success proof';

// Sends part of a body and never ends it.
function stalled(status: number, text: string, type: string, cancelled: () => void) {
	return () =>
		new Response(
			new ReadableStream({
				start: (controller) => controller.enqueue(new TextEncoder().encode(text)),
				cancel: cancelled
			}),
			{ status, headers: { 'Content-Type': type, 'cf-ray': RAY } }
		);
}

describe('release checker replies', () => {
	it.each([
		['a Worker exception', 500, problem(1101), PROBLEM, ', Cloudflare error 1101'],
		['an unreachable host', 522, problem(522), PROBLEM, ', Cloudflare error 522'],
		['a page instead of JSON', 500, errorPage(1101), HTML, '']
	])('fails at once on %s and logs what identifies it', async (_name, status, body, type, code) => {
		expect(await run([cloudflare(status, body, type)])).toEqual({
			error: `${FAILED} (HTTP ${status}, cf-ray ${RAY}${code})`,
			attempts: 1
		});
	});

	it('waits while Cloudflare reports 1042 and then 1105', async () => {
		expect(await run([cloudflare(404, problem(1042)), cloudflare(503, problem(1105))])).toEqual({
			error: '',
			attempts: 3
		});
		expect(accepted).toBe('application/problem+json');
		expect(logged.slice(0, 2)).toEqual([
			`Waiting for the release checker to start serving (HTTP 404, cf-ray ${RAY}, Cloudflare error 1042).`,
			`Waiting for the release checker to start serving (HTTP 503, cf-ray ${RAY}, Cloudflare error 1105).`
		]);
	});

	it('stops waiting for 1105 after 90 seconds', async () => {
		const replies = Array.from({ length: 30 }, () => cloudflare(503, problem(1105)));
		expect(await run(replies)).toEqual({
			error: `The release checker did not start serving (HTTP 503, cf-ray ${RAY}, Cloudflare error 1105)`,
			attempts: 19
		});
	});

	it.each([
		['a failed check', 500, 'The canary token has the wrong workspace', TEXT],
		['a failed check that names 1105', 500, 'error code: 1105', TEXT],
		['a 500 with 1105 in JSON', 500, problem(1105), PROBLEM],
		['an unsigned 200 with 1105 in JSON', 200, problem(1105), PROBLEM],
		['another 503 code', 503, problem(1102), PROBLEM],
		['a 503 without a code', 503, 'Service Unavailable', TEXT],
		['a 503 page with an 1105 heading', 503, errorPage(1105), HTML],
		['1105 only in a script', 503, '<script>let e = "error code: 1105"</script>', HTML],
		['1105 only in a comment', 503, '<!-- <b>error</b> error code: 1105 --><p>Busy</p>', HTML],
		['1105 in single quotes', 503, "Example: 'error code: 1105'", TEXT],
		['1105 in double quotes', 503, 'Example: "error code: 1105"', TEXT],
		['JSON sent as a page', 503, problem(1105), HTML],
		['JSON of another type', 503, problem(1105), 'application/problem+json-seq'],
		['JSON quoted inside text', 503, `Example: ${problem(1105)}`, PROBLEM],
		['JSON quoted inside JSON', 503, JSON.stringify({ detail: problem(1105) }), PROBLEM],
		['JSON not from Cloudflare', 503, problem(1105, { cloudflare_error: false }), PROBLEM],
		['a code that is text', 503, problem(1105, { error_code: '1105' }), PROBLEM],
		['JSON null', 503, 'null', PROBLEM],
		['a refused client', 403, problem(1010), PROBLEM]
	])('never retries %s', async (_name, status, body, type) => {
		const { error, attempts } = await run([cloudflare(status, body, type)]);
		expect(attempts).toBe(1);
		expect(error).toContain(`${FAILED}${type === TEXT ? `: ${body}` : ''} (HTTP ${status}, cf-ray`);
	});

	it.each([
		['markup after a text prefix', 'Busy <p title="x">Your IP: 192.0.2.7</p>', TEXT],
		['the end of a tag', 'title="x">Your IP: 192.0.2.7', TEXT],
		['a page without tags', 'Your IP: 192.0.2.7', HTML]
	])('keeps %s out of the log', async (_name, body, type) => {
		expect(await run([cloudflare(500, body, type)])).toEqual({
			error: `${FAILED} (HTTP 500, cf-ray ${RAY})`,
			attempts: 1
		});
	});

	it('fails at once when a failed check follows a startup reply', async () => {
		const { error, attempts } = await run([
			cloudflare(404, problem(1042)),
			cloudflare(503, problem(1105)),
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

	describe('with a body that never ends', () => {
		let limits: number[];

		// Record each read limit, and let it pass in real milliseconds on the test's clock.
		beforeEach(() => {
			limits = [];
			const timeout = AbortSignal.timeout.bind(AbortSignal);
			vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
				if (ms === 100_000) return timeout(ms);
				limits.push(ms);
				const signal = timeout(5);
				signal.addEventListener('abort', () => vi.setSystemTime(Date.now() + ms));
				return signal;
			});
		});

		it('cancels a 404 and calls again', async () => {
			const cancelled = vi.fn();
			expect(await run([stalled(404, 'Not', TEXT, cancelled)])).toEqual({ error: '', attempts: 2 });
			expect(limits).toEqual([5_000]);
			expect(cancelled).toHaveBeenCalledTimes(1);
		});

		it('fails at once on a 503 that never names its code', async () => {
			const cancelled = vi.fn();
			const reply = stalled(503, problem(1105).slice(0, -1), PROBLEM, cancelled);
			expect(await run([reply])).toEqual({
				error: `${FAILED} (HTTP 503, cf-ray ${RAY})`,
				attempts: 1
			});
			expect(cancelled).toHaveBeenCalledTimes(1);
		});

		it('still ends the wait on time', async () => {
			const replies = Array.from({ length: 30 }, () => stalled(404, 'Not', TEXT, () => {}));
			expect(await run(replies)).toEqual({
				error: `The release checker did not start serving (HTTP 404, cf-ray ${RAY})`,
				attempts: 10
			});
			expect(limits).toEqual([...Array(9).fill(5_000), 1_000]);
		});
	});
});

describe('release checker deletion', () => {
	const READ = [`${SCRIPT}/settings`, { allowMissingWorker: true }];

	// Answers the delete, then each settings read with the next value. An error value is thrown.
	async function remove(read: (index: number) => unknown) {
		let reads = 0;
		const api = vi.fn(async (_path: string, init: { method?: string }) => {
			if (init.method === 'DELETE') return null;
			const settings = read(reads++);
			if (settings instanceof Error) throw settings;
			return settings;
		});
		const error = await deleteChecker(api, ACCOUNT, NAME).then(
			() => '',
			(reason: Error) => reason.message
		);
		expect(api.mock.calls).toEqual([
			[SCRIPT, { method: 'DELETE', allowMissingWorker: true }],
			...Array.from({ length: reads }, () => READ)
		]);
		return { error, reads };
	}

	it('accepts a checker that is still visible briefly after deletion', async () => {
		expect(await remove((index) => (index < 2 ? { bindings: [] } : null))).toEqual({
			error: '',
			reads: 3
		});
		expect(logged).toEqual([`Deleted release checker ${NAME} and verified its absence.`]);
	});

	it('stops after 30 seconds, one read every two seconds', async () => {
		expect(await remove(() => ({ bindings: [] }))).toEqual({
			error: 'The release checker still exists after deletion',
			reads: 16
		});
		expect(logged).toEqual([]);
	});

	it.each([
		['the first read', 0],
		['a later read', 1]
	])('fails at once on an API error in %s', async (_name, failing) => {
		const error = 'Cloudflare API returned HTTP 500 (codes: 10013)';
		expect(
			await remove((index) => (index === failing ? new Error(error) : { bindings: [] }))
		).toEqual({ error, reads: failing + 1 });
	});
});
