import { randomBytes } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import {
	checkerKey,
	checkerProof,
	checkerTrigger,
	PROOF_HEADER,
	TRIGGER_HEADER,
	TRIGGER_PATH
} from './canary-worker.mjs';
import { check, readCapped, ReleaseError, validateFixture, VERSION_ID } from './smoke-checks.mjs';

const CHECKER_PREFIX = 'ts-kofra-mcp-releasecanary-checker-';
const CHECKER_NAME = /^ts-kofra-mcp-releasecanary-checker-[0-9a-f]{24}$/;
const MODULES = ['canary-worker.mjs', 'smoke-checks.mjs'];
const CHECKER_WINDOW_MS = 5 * 60_000;
const ABSENCE_WAIT_MS = 30_000;

// Cloudflare sends its own errors in this format when a request asks for it, and as HTML otherwise.
// https://developers.cloudflare.com/fundamentals/reference/error-responses/
const PROBLEM_TYPE = 'application/problem+json';
const READ_MS = 5_000;

// An unfinished body must not use up the startup wait. Always leave a second, because a failed check can
// take longer than that wait to report its reason.
function readReply(response, remainingMs) {
	const signal = AbortSignal.timeout(Math.max(1_000, Math.min(READ_MS, remainingMs)));
	const body = response.body?.pipeThrough(new TransformStream(), { signal });
	return readCapped(new Response(body, { headers: response.headers })).catch(() => '');
}

function cloudflareErrorCode(body) {
	try {
		const problem = JSON.parse(body);
		return problem.cloudflare_error === true && Number.isInteger(problem.error_code)
			? problem.error_code
			: undefined;
	} catch {
		return undefined;
	}
}

// CI prints this in a public log. Quote only plain text, as one short printable line, so a reply cannot
// add lines, commands or page markup to the log.
async function describeReply(response, remainingMs) {
	const body = await readReply(response, remainingMs);
	const type = response.headers.get('Content-Type')?.split(';')[0];
	const code = type === PROBLEM_TYPE ? cloudflareErrorCode(body) : undefined;
	const line = body
		.replace(/[^\x20-\x7e]+/g, ' ')
		.trim()
		.slice(0, 120);
	const quotable = line && type === 'text/plain' && !/[<>]/.test(line);
	const ray = /^[0-9a-f]{16}(?:-[A-Z]{3})?$/.exec(response.headers.get('cf-ray') ?? '')?.[0];
	const facts = [`HTTP ${response.status}`];
	if (ray) facts.push(`cf-ray ${ray}`);
	if (code) facts.push(`Cloudflare error ${code}`);
	return { code, reason: quotable ? `: ${line}` : '', facts: ` (${facts.join(', ')})` };
}

// Cloudflare answers a new workers.dev address with 404 until it propagates, and with 503 and error 1105
// when the Worker has not finished loading. The checker reports a failed check as 500, never as either.
// https://developers.cloudflare.com/workers/observability/errors/#error-pages-generated-by-workers
function isStarting(status, code) {
	return status === 404 || (status === 503 && code === 1105);
}

export function newCheckerName() {
	return `${CHECKER_PREFIX}${randomBytes(12).toString('hex')}`;
}

function checkerPath(account, name) {
	check(CHECKER_NAME.test(name), 'Invalid release checker name');
	return `/accounts/${account}/workers/scripts/${name}`;
}

export async function deleteChecker(api, account, name) {
	const path = checkerPath(account, name);
	await api(path, { method: 'DELETE', allowMissingWorker: true });
	// Cloudflare can still return the settings for a moment after the delete.
	const deadline = Date.now() + ABSENCE_WAIT_MS;
	while ((await api(`${path}/settings`, { allowMissingWorker: true })) !== null) {
		check(Date.now() < deadline, 'The release checker still exists after deletion');
		await delay(2_000);
	}
	console.log(`Deleted release checker ${name} and verified its absence.`);
}

function checkerUpload({ worker, compatibility_date, token, workspace, version, secret }) {
	const form = new FormData();
	form.set(
		'metadata',
		JSON.stringify({
			main_module: 'canary-worker.mjs',
			compatibility_date,
			observability: { enabled: false },
			bindings: [
				{ name: 'RELEASE_WORKER', type: 'service', service: worker, environment: 'production' },
				{ name: 'CHECKER_KEY', type: 'secret_text', text: secret },
				{ name: 'MCP_CANARY_TOKEN', type: 'secret_text', text: token },
				{ name: 'MCP_CANARY_WORKSPACE', type: 'secret_text', text: workspace },
				{ name: 'RELEASE_VERSION', type: 'plain_text', text: version },
				{
					name: 'CHECKER_EXPIRES_AT',
					type: 'plain_text',
					text: String(Date.now() + CHECKER_WINDOW_MS)
				}
			]
		})
	);
	for (const name of MODULES) {
		const bytes = readFileSync(new URL(name, import.meta.url));
		form.set(name, new Blob([bytes], { type: 'application/javascript+module' }), name);
	}
	return form;
}

export async function runChecker({
	api,
	account,
	worker,
	name = newCheckerName(),
	compatibility_date,
	version,
	token,
	workspace,
	output = '',
	fetch = globalThis.fetch,
	waitMs = 90_000
}) {
	validateFixture(token, workspace);
	check(VERSION_ID.test(version), 'RELEASE_VERSION is missing or invalid');
	const path = checkerPath(account, name);
	const { subdomain } = await api(`/accounts/${account}/workers/subdomain`);
	check(
		/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(subdomain ?? ''),
		'The account has no workers.dev subdomain'
	);
	const url = `https://${name}.${subdomain}.workers.dev${TRIGGER_PATH}`;
	const secret = randomBytes(32).toString('base64');
	const key = await checkerKey(secret);
	const trigger = await checkerTrigger(key);
	const proof = await checkerProof(key, version);
	const form = checkerUpload({ worker, compatibility_date, token, workspace, version, secret });
	check(
		(await api(`${path}/settings`, { allowMissingWorker: true })) === null,
		'The release checker name already exists'
	);
	if (output) appendFileSync(output, `checker=${name}\n`);

	try {
		await api(path, { method: 'PUT', body: form });
		await api(`${path}/subdomain`, {
			method: 'POST',
			body: { enabled: true, previews_enabled: false }
		});
		const enabled = await api(`${path}/subdomain`);
		check(
			enabled.enabled === true && enabled.previews_enabled === false,
			'The checker workers.dev settings did not match'
		);

		const deadline = Date.now() + waitMs;
		for (;;) {
			const response = await fetch(url, {
				method: 'POST',
				headers: { Accept: PROBLEM_TYPE, [TRIGGER_HEADER]: trigger },
				redirect: 'manual',
				signal: AbortSignal.timeout(100_000)
			}).catch((error) => {
				if (error?.name === 'TimeoutError')
					throw new ReleaseError('Private canary invocation timed out');
				return undefined;
			});
			if (response?.status === 204 && response.headers.get(PROOF_HEADER) === proof) {
				await response.body?.cancel();
				break;
			}
			const reply = response && (await describeReply(response, deadline - Date.now()));
			if (reply && !isStarting(response.status, reply.code))
				throw new ReleaseError(
					`Private canary failed or returned no signed success proof${reply.reason}${reply.facts}`
				);
			const facts = reply?.facts ?? ' (no HTTP reply)';
			check(Date.now() < deadline, `The release checker did not start serving${facts}`);
			console.log(`Waiting for the release checker to start serving${facts}.`);
			await delay(5_000);
		}
		console.log(
			'Private canary: fixture identity, bucket and usage reads, invalid bearer and scope refusal verified.'
		);
	} finally {
		await deleteChecker(api, account, name);
	}
}
