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
import { deleteChecker, runChecker } from './checker.mjs';
import {
	check,
	DOCS_TOOLS,
	fromRelease,
	mcpClient,
	readCapped,
	ReleaseError,
	sameSet,
	VERSION_ID,
	versionedFetch
} from './smoke-checks.mjs';

const PRODUCTION_HOST = 'mcp.kofra.app';
const PRODUCTION = { worker: 'kofra-mcp-docs', api: 'https://api.kofra.app' };
const PREVIEW_API = 'https://api-staging.kofra.app';
const ZONE = 'kofra.app';
const BUNDLE = 'release-bundle';
export function previewWorker(stage) {
	check(/^pr-[1-9][0-9]{0,8}$/.test(stage ?? ''), 'Missing or invalid STAGE');
	return `ts-kofra-mcp-${stage.replace('-', '')}`;
}

export function releaseSettings(env) {
	const target = env.TARGET;
	check(target === 'production' || target === 'preview', 'Invalid release target');
	if (target === 'preview') {
		return { target, host: '', preview: true, worker: previewWorker(env.STAGE), api: PREVIEW_API };
	}
	const host = env.MCP_HOST ?? '';
	check(/^[a-z0-9]+(?:-[a-z0-9]+)*\.kofra\.app$/.test(host), 'Missing or invalid MCP_HOST');
	check(
		(target === 'production') === (host === PRODUCTION_HOST),
		'Only the production release serves mcp.kofra.app'
	);
	return { target, host, ...PRODUCTION };
}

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
		workers_dev: settings.preview === true,
		preview_urls: false,
		upload_source_maps: false,
		vars: { KOFRA_API_ORIGIN: settings.api },
		worker_loaders: source.worker_loaders,
		version_metadata: source.version_metadata,
		observability: source.observability
	};
}

export function cloudflareApi(env) {
	const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = env;
	check(/^[0-9a-f]{32}$/.test(account ?? '') && token, 'Missing Cloudflare deployment credentials');
	return async (path, { method = 'GET', body, allowMissingWorker = false } = {}) => {
		const headers = { Authorization: `Bearer ${token}` };
		if (body && !(body instanceof FormData)) {
			headers['Content-Type'] = 'application/json';
			body = JSON.stringify(body);
		}
		const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
			method,
			redirect: 'error',
			headers,
			body,
			signal: AbortSignal.timeout(30_000)
		});
		if (response.status === 204) return null;
		const info = await response.json();
		if (!response.ok || !info.success) {
			const codes = (info.errors ?? [])
				.map(({ code }) => code)
				.filter((code) => Number.isSafeInteger(code));
			if (allowMissingWorker && response.status === 404 && codes.length === 1 && codes[0] === 10007)
				return null;
			throw new ReleaseError(
				`Cloudflare API returned HTTP ${response.status} (codes: ${codes.join(', ')})`
			);
		}
		return info.result;
	};
}

export async function deploy(env, { bundle = BUNDLE, wrangler = wranglerDeploy } = {}) {
	const settings = releaseSettings(env);
	const account = env.CLOUDFLARE_ACCOUNT_ID;
	const api = cloudflareApi(env);

	const files = readdirSync(bundle);
	const source = parseJsonc(readFileSync('wrangler.jsonc', 'utf8'));
	const config = releaseConfig(source, settings, files);
	const digest = createHash('sha256')
		.update(readFileSync(join(bundle, 'index.js')))
		.digest('hex');
	console.log(
		`Deploying ${settings.worker} (index.js sha256 ${digest}) to ${settings.host || 'its workers.dev address'}`
	);

	const domainsPath = `/accounts/${account}/workers/domains`;
	let zone;
	let checkRoutes = async () => {};
	if (!settings.preview) {
		const existing = (await api(`${domainsPath}?hostname=${settings.host}`)).filter(
			(entry) => entry.hostname === settings.host
		);
		check(existing.length <= 1, 'Unexpected Custom Domain records');
		const zones = await api(`/zones?name=${ZONE}&status=active&account.id=${account}`);
		check(zones.length === 1, 'Expected one active kofra.app zone in the deployment account');
		zone = zones[0].id;
		// A matching Workers Route takes priority over the Custom Domain release Worker.
		checkRoutes = async () => {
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
	}

	const configPath = join(bundle, 'wrangler.release.json');
	writeFileSync(configPath, JSON.stringify(config, null, '\t'));
	const uploaded = wrangler(configPath, env);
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

	if (settings.preview) {
		const subdomain = await api(
			`/accounts/${account}/workers/scripts/${settings.worker}/subdomain`
		);
		check(
			subdomain.enabled === true && subdomain.previews_enabled === false,
			'The preview workers.dev route is not enabled without per-version previews'
		);
		console.log(`Version ${version} of ${settings.worker} serves its workers.dev address.`);
	} else {
		await api(domainsPath, {
			method: 'PUT',
			body: {
				hostname: settings.host,
				service: settings.worker,
				zone_id: zone,
				enabled: true,
				previews_enabled: false
			}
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
		await checkRoutes();
		const subdomain = await api(
			`/accounts/${account}/workers/scripts/${settings.worker}/subdomain`
		);
		check(
			subdomain.enabled === false && subdomain.previews_enabled === false,
			'The workers.dev route or its previews are still enabled'
		);
		console.log(
			`Version ${version} of ${settings.worker} serves ${settings.host}; workers.dev is off.`
		);
	}
	if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `version=${version}\n`);
}

function wranglerDeploy(configPath, env) {
	// Wrangler's own output and debug log can quote request paths and upstream errors, so
	// both stay off the job log and the runner's disk.
	const logs = mkdtempSync(join(tmpdir(), 'wrangler-'));
	try {
		const result = spawnSync('pnpm', ['exec', 'wrangler', 'deploy', '--config', configPath], {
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
		check(result.status === 0, `Worker deploy failed (exit ${result.status ?? 'unavailable'})`);
		return deployedVersion(readFileSync(join(logs, 'output.json'), 'utf8'));
	} finally {
		rmSync(logs, { recursive: true, force: true });
	}
}

export function deployedVersion(output) {
	const ids = output
		.split('\n')
		.filter((line) => line.trim())
		.map((line) => JSON.parse(line))
		.filter((entry) => entry.type === 'deploy')
		.map((entry) => entry.version_id);
	return ids.length === 1 && VERSION_ID.test(ids[0]) ? ids[0] : undefined;
}

export function routeMatchesHost(pattern, host) {
	const hostPart = String(pattern)
		.replace(/^https?:\/\//i, '')
		.split('/', 1)[0]
		.toLowerCase();
	if (hostPart.startsWith('*')) return host.endsWith(hostPart.slice(1));
	return hostPart === host;
}

async function previewHost(env, worker) {
	const { subdomain } = await cloudflareApi(env)(
		`/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/subdomain`
	);
	check(
		/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(subdomain ?? ''),
		'The account has no workers.dev subdomain'
	);
	return `${worker}.${subdomain}.workers.dev`;
}

export async function destroyPreview(env) {
	const settings = releaseSettings({ ...env, TARGET: 'preview' });
	const api = cloudflareApi(env);
	try {
		await api(
			`/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${settings.worker}?force=true`,
			{
				method: 'DELETE'
			}
		);
	} catch (error) {
		if (!(error instanceof ReleaseError && error.message.includes('HTTP 404'))) throw error;
	}
	console.log(`${settings.worker} is removed.`);
}

export async function smokePublic(
	{ base, version, waitMs = 480_000, settle = {} },
	fetch = globalThis.fetch
) {
	const edge = versionedFetch(fetch, version, settle);
	const probeIndex = () =>
		fetch(new URL('/', base), {
			redirect: 'manual',
			signal: AbortSignal.timeout(15_000),
			headers: { 'Cache-Control': 'no-cache' }
		});
	const get = (path, init = {}) =>
		edge(new URL(path, base), {
			redirect: 'manual',
			...init,
			headers: { 'Cache-Control': 'no-cache', ...init.headers }
		});

	// A new Custom Domain needs a few minutes for DNS and its certificate, and an earlier
	// version can answer for a few seconds after an upload.
	const deadline = Date.now() + waitMs;
	for (;;) {
		try {
			const index = await probeIndex();
			const ready = index.status === 200 && fromRelease(index, version);
			const text = await readCapped(index);
			if (ready && text.includes('Workspace MCP: /mcp')) break;
		} catch {}
		check(Date.now() < deadline, `${new URL(base).hostname} did not start serving the Worker`);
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
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const command = process.argv[2];
		if (command === 'deploy') await deploy(process.env);
		else if (command === 'smoke') {
			const settings = releaseSettings(process.env);
			const host = settings.preview
				? await previewHost(process.env, settings.worker)
				: settings.host;
			await smokePublic({ base: `https://${host}`, version: process.env.RELEASE_VERSION });
		} else if (command === 'destroy') {
			await destroyPreview(process.env);
		} else if (command === 'canary') {
			const env = process.env;
			const { worker } = releaseSettings(env);
			const source = parseJsonc(readFileSync('wrangler.jsonc', 'utf8'));
			await runChecker({
				api: cloudflareApi(env),
				account: env.CLOUDFLARE_ACCOUNT_ID,
				worker,
				compatibility_date: source.compatibility_date,
				version: env.RELEASE_VERSION,
				token: env.MCP_CANARY_TOKEN,
				workspace: env.MCP_CANARY_WORKSPACE,
				output: env.GITHUB_OUTPUT
			});
		} else if (command === 'cleanup') {
			const env = process.env;
			await deleteChecker(cloudflareApi(env), env.CLOUDFLARE_ACCOUNT_ID, env.RELEASE_CHECKER);
		} else throw new ReleaseError('Usage: mcp-release.mjs deploy|smoke|canary|cleanup|destroy');
	} catch (error) {
		// Network and parser errors can quote URLs, headers or response data.
		console.error(error instanceof ReleaseError ? error.message : 'Release step failed');
		process.exitCode = 1;
	}
}
