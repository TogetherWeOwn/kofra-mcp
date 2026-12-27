import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { Miniflare } from 'miniflare';
import { unstable_readConfig } from 'wrangler';
import { PROOF_HEADER, TRIGGER_HEADER } from '../tools/release/canary-worker.mjs';
import { runChecker } from '../tools/release/checker.mjs';
import { ReleaseError } from '../tools/release/smoke-checks.mjs';

const ACCOUNT = '0'.repeat(32);
const CHECKER_NAME = `ts-kofra-mcp-releasecanary-checker-${'0'.repeat(24)}`;
const SCRIPT_PATH = `/accounts/${ACCOUNT}/workers/scripts/${CHECKER_NAME}`;
const TOKEN = 'release-canary-token-0123456789abcdef';
const WORKSPACE = 'ws_fixture';
const VERSION = '0f6a2b4c-1d3e-4f50-8a9b-0c1d2e3f4a5b';
const REQUEST_ID = '22222222-3333-4444-8555-666666666666';
const API_ORIGIN = 'https://api-staging.kofra.app';
const GENERIC_REASON = 'The release checks failed unexpectedly';
const PROOF_PREFIX = 'Private canary failed or returned no signed success proof';
const FUTURE = new Date(Date.now() + 60 * 86_400_000).toISOString();

const { compatibility_date, compatibility_flags } = unstable_readConfig({});
const dist = new URL('../dist/', import.meta.url);
const bundleScript = await readFile(new URL('index.js', dist), 'utf8');
const contentModule = bundleScript.match(/from "\.\/([a-f0-9]+-content\.json)"/)?.[1];
assert.ok(contentModule, 'Wrangler bundle is missing the documentation text module');
const contentText = await readFile(new URL(contentModule, dist), 'utf8');

function validIdentity(overrides = {}) {
	return {
		id: 'tok_01jd3p5d9v1n6z8r0t2v4x6y8a',
		workspace_id: WORKSPACE,
		scopes: ['buckets:read', 'usage:read'],
		buckets: null,
		allowed_ips: null,
		agent: false,
		expires_at: FUTURE,
		...overrides
	};
}

function validUsageSnapshot() {
	return {
		as_of: FUTURE,
		stored_bytes: 0,
		object_count: 0,
		storage_limit_bytes: null,
		over_limit: null,
		upload_24h: {
			limit_bytes: null,
			used_bytes: 0,
			remaining_bytes: null,
			resets_at: FUTURE
		},
		downloads: {
			period_start: FUTURE,
			allowance_bytes: null,
			used_bytes: 0,
			over_bytes: 0
		},
		open_uploads: { count: 0, limit: 1000 }
	};
}

function createOfflineApi(overrides = {}) {
	const seen = [];
	const handler = async (request) => {
		const target = new URL(request.url);
		seen.push(`${target.origin}${target.pathname}`);
		if (request.headers.get('Authorization') !== `Bearer ${TOKEN}`) {
			return Response.json({ status: 401, code: 'unauthenticated' }, { status: 401 });
		}
		const custom = overrides[target.pathname];
		if (custom) return custom(request);
		if (target.pathname === '/v1/tokens/verify') return Response.json(validIdentity());
		if (target.pathname === '/v1/buckets') return Response.json({ data: [], next_cursor: null });
		if (target.pathname === '/v1/usage/days') return Response.json({ data: [], next_cursor: null });
		if (target.pathname === '/v1/usage') return Response.json(validUsageSnapshot());
		return Response.json({ status: 403, code: 'insufficient_scope' }, { status: 403 });
	};
	return { seen, handler };
}

function buildReleaseTargetWorker({ mockApi, customWorkerScript, parentFetches }) {
	const outboundService = {
		type: 'fetcher',
		handler: (request) => {
			parentFetches.push(request.url);
			return new Response(null, { status: 502 });
		}
	};
	if (customWorkerScript) {
		return {
			config: {
				name: 'release-target',
				compatibilityDate: compatibility_date,
				manifest: {
					mainModule: 'index.js',
					modules: {
						'index.js': { type: 'esm', contents: customWorkerScript }
					}
				}
			},
			dev: { outboundService }
		};
	}
	const entry = `
		import app from './app.js';
		export { RequestLog } from './app.js';
		export default {
			fetch(request, env, ctx) {
				return app.fetch(request, {
					...env,
					PRIVATE_API: {
						get: (name, load) => env.PRIVATE_API.get(name, async () => {
							const code = await load();
							if (code.compatibilityDate !== ${JSON.stringify(compatibility_date)}) {
								throw new Error('Review the Dynamic Worker compatibility date after updating Wrangler config');
							}
							return { ...code, globalOutbound: env.MOCK_API };
						})
					}
				}, ctx);
			}
		};`;
	return {
		config: {
			name: 'release-target',
			compatibilityDate: compatibility_date,
			compatibilityFlags: compatibility_flags,
			env: {
				KOFRA_API_ORIGIN: { type: 'text', value: API_ORIGIN },
				CF_VERSION_METADATA: { type: 'json', value: { id: VERSION } },
				PRIVATE_API: { type: 'worker-loader' },
				MOCK_API: { type: 'fetcher', handler: mockApi }
			},
			exports: { RequestLog: { type: 'worker' } },
			manifest: {
				mainModule: 'index.js',
				modules: {
					'index.js': { type: 'esm', contents: entry },
					'app.js': { type: 'esm', contents: bundleScript },
					[contentModule]: { type: 'text', contents: contentText }
				}
			}
		},
		dev: { outboundService }
	};
}

async function buildUploadedCheckerWorker(form, parentFetches) {
	const metadata = JSON.parse(String(form.get('metadata')));
	const env = {};
	for (const binding of metadata.bindings) {
		if (binding.type === 'service') {
			env[binding.name] = { type: 'worker', worker: binding.service };
		} else if (binding.type === 'secret_text' || binding.type === 'plain_text') {
			env[binding.name] = { type: 'text', value: binding.text };
		} else {
			throw new Error(`Unexpected checker binding type: ${binding.type}`);
		}
	}
	const uploadedModules = await Promise.all(
		[...form.entries()]
			.filter(([key]) => key !== 'metadata')
			.map(async ([key, value]) => [key, { type: 'esm', contents: await value.text() }])
	);
	const modules = {
		'entry.mjs': {
			type: 'esm',
			contents: `export { default } from ${JSON.stringify(`./${metadata.main_module}`)};`
		},
		...Object.fromEntries(uploadedModules)
	};
	return {
		config: {
			name: 'release-checker',
			compatibilityDate: metadata.compatibility_date,
			env,
			manifest: {
				mainModule: 'entry.mjs',
				modules
			}
		},
		dev: {
			outboundService: {
				type: 'fetcher',
				handler: (request) => {
					parentFetches.push(request.url);
					return new Response(null, { status: 502 });
				}
			}
		}
	};
}

async function runOfflineCanary({ apiOverrides, customWorkerScript } = {}) {
	const { seen: apiCalls, handler: mockApi } = createOfflineApi(apiOverrides);
	const parentFetches = [];
	const cloudflareCalls = [];
	let uploaded = false;
	let runtime;
	let checkerReply;

	const api = async (path, init = {}) => {
		cloudflareCalls.push([path, init.method ?? 'GET', init.allowMissingWorker ?? false]);
		if (path === `/accounts/${ACCOUNT}/workers/subdomain`) return { subdomain: 'fixture' };
		if (path === `${SCRIPT_PATH}/settings`) return uploaded ? {} : null;
		if (path === `${SCRIPT_PATH}/subdomain`) return { enabled: true, previews_enabled: false };
		assert.equal(path, SCRIPT_PATH);
		if (init.method === 'DELETE') {
			uploaded = false;
			return null;
		}
		assert.equal(init.method, 'PUT');
		const checkerWorker = await buildUploadedCheckerWorker(init.body, parentFetches);
		const targetWorker = buildReleaseTargetWorker({
			mockApi,
			customWorkerScript,
			parentFetches
		});
		runtime = new Miniflare({ workers: [checkerWorker, targetWorker] });
		await runtime.ready;
		uploaded = true;
		return null;
	};

	const triggerFetch = async (url, init = {}) => {
		const target = new URL(url);
		assert.equal(target.href, `https://${CHECKER_NAME}.fixture.workers.dev/check`);
		const headers = new Headers(init.headers);
		assert.equal(headers.has('Authorization'), false);
		assert.equal(headers.get(TRIGGER_HEADER)?.includes(TOKEN), false);
		const ready = await runtime.ready;
		const live = await globalThis.fetch(new URL(target.pathname, ready), {
			method: init.method,
			headers,
			redirect: 'manual'
		});
		const body = await live.text();
		checkerReply = {
			status: live.status,
			cacheControl: live.headers.get('cache-control'),
			contentType: live.headers.get('content-type'),
			proof: live.headers.get(PROOF_HEADER),
			body
		};
		return new Response(live.status === 204 ? null : body, {
			status: live.status,
			headers: live.headers
		});
	};

	let caught = null;
	try {
		await runChecker({
			api,
			account: ACCOUNT,
			worker: 'release-target',
			name: CHECKER_NAME,
			compatibility_date,
			version: VERSION,
			token: TOKEN,
			workspace: WORKSPACE,
			fetch: triggerFetch,
			waitMs: 0
		});
	} catch (error) {
		caught = error;
	} finally {
		await runtime?.dispose();
	}

	assert.deepEqual(parentFetches, [], 'Offline canary attempted a direct outbound request');
	assert.deepEqual(cloudflareCalls.slice(-2), [
		[SCRIPT_PATH, 'DELETE', true],
		[`${SCRIPT_PATH}/settings`, 'GET', true]
	]);
	assert.ok(checkerReply, 'Expected the uploaded checker Worker to handle the signed trigger');
	return { caught, checkerReply, apiCalls };
}

function assertNoLeak(text, forbidden) {
	assert.equal(text.includes(TOKEN), false, 'Leaked the fixture bearer token');
	for (const marker of forbidden) {
		assert.equal(text.includes(marker), false, `Leaked synthetic provider text: ${marker}`);
	}
}

function assertFailureReply({ caught, checkerReply }, expectedReason, forbidden) {
	assert.equal(checkerReply.status, 500);
	assert.equal(checkerReply.body, expectedReason);
	assert.equal(checkerReply.cacheControl, 'no-store');
	assert.equal(checkerReply.contentType, 'text/plain; charset=utf-8');
	assertNoLeak(checkerReply.body, forbidden);

	assert.ok(caught instanceof ReleaseError);
	assert.equal(caught.message, `${PROOF_PREFIX}: ${expectedReason} (HTTP 500)`);
	assertNoLeak(caught.message, forbidden);
}

describe('offline canary failure diagnostics in workerd', () => {
	it('verifies a healthy offline release bundle through the service binding', async () => {
		const { caught, checkerReply, apiCalls } = await runOfflineCanary();
		assert.equal(caught, null);
		assert.equal(checkerReply.status, 204);
		assert.equal(checkerReply.cacheControl, 'no-store');
		assert.equal(checkerReply.body, '');
		assert.ok(checkerReply.proof && checkerReply.proof.length > 0);
		assert.ok(apiCalls.includes(`${API_ORIGIN}/v1/tokens/verify`));
		assert.ok(apiCalls.includes(`${API_ORIGIN}/v1/buckets`));
		assert.ok(apiCalls.includes(`${API_ORIGIN}/v1/usage/days`));
		assert.ok(apiCalls.includes(`${API_ORIGIN}/v1/usage`));
		assert.ok(apiCalls.includes(`${API_ORIGIN}/v1/keys`));
		assert.ok(apiCalls.every((url) => url.startsWith(`${API_ORIGIN}/`)));
	});

	it('reports the specific diagnostic when /v1/usage fails without leaking provider text', async () => {
		const detailMarker = 'synthetic-provider-detail-4a8b1f';
		const hintMarker = 'synthetic-provider-hint-9e2c3d';
		const result = await runOfflineCanary({
			apiOverrides: {
				'/v1/usage': () =>
					Response.json(
						{
							status: 503,
							code: 'service_unavailable',
							title: 'Upstream outage',
							detail: `${detailMarker} ${TOKEN}`,
							hint: hintMarker
						},
						{ status: 503 }
					)
			}
		});
		assertFailureReply(result, 'The canary current usage read failed', [detailMarker, hintMarker]);
	});

	it('distinguishes fixture validation failures without leaking synthetic values', async () => {
		const wrongWorkspace = 'ws_member';
		const workspaceRun = await runOfflineCanary({
			apiOverrides: {
				'/v1/tokens/verify': () => Response.json(validIdentity({ workspace_id: wrongWorkspace }))
			}
		});
		assertFailureReply(workspaceRun, 'The canary token belongs to another workspace', [
			wrongWorkspace
		]);

		const bucketMarker = 'synthetic-bucket-alpha';
		const bucketRun = await runOfflineCanary({
			apiOverrides: {
				'/v1/buckets': () =>
					Response.json({
						data: [
							{
								name: bucketMarker,
								created_at: '2026-11-19T10:00:00Z',
								stored_bytes: 0,
								object_count: 0
							}
						],
						next_cursor: null
					})
			}
		});
		assertFailureReply(bucketRun, 'The canary workspace is not empty', [bucketMarker]);
	});

	it('reports only the route status when the bound Worker returns HTTP 500 with provider text', async () => {
		const providerBody = 'synthetic-upstream-banner-7c4d9e';
		const result = await runOfflineCanary({
			customWorkerScript: `
				export default {
					fetch() {
						return new Response(${JSON.stringify(`${providerBody} ${TOKEN}`)}, {
							status: 500,
							headers: {
								'Content-Type': 'text/plain; charset=utf-8',
								'Kofra-MCP-Version': ${JSON.stringify(VERSION)},
								'Kofra-Request-Id': ${JSON.stringify(REQUEST_ID)}
							}
						});
					}
				};`
		});
		assertFailureReply(result, '/mcp initialize returned HTTP 500', [providerBody]);
	});

	it('returns only the generic fallback when a malformed MCP reply throws a parser error', async () => {
		const shortPrefix = 'prov8f1d4c';
		const providerText = `${shortPrefix} synthetic-gateway-html-8f1d4c`;
		const result = await runOfflineCanary({
			customWorkerScript: `
				export default {
					fetch() {
						return new Response(${JSON.stringify(`${providerText} ${TOKEN}`)}, {
							status: 200,
							headers: {
								'Content-Type': 'application/json',
								'Kofra-MCP-Version': ${JSON.stringify(VERSION)},
								'Kofra-Request-Id': ${JSON.stringify(REQUEST_ID)}
							}
						});
					}
				};`
		});
		assertFailureReply(result, GENERIC_REASON, [shortPrefix, providerText, 'SyntaxError']);
	});

	it('returns only the generic fallback when the service binding throws with provider text', async () => {
		const crashMarker = 'synthetic-provider-crash-6b5a2e';
		const result = await runOfflineCanary({
			customWorkerScript: `
				export default {
					fetch() {
						throw new Error(${JSON.stringify(`${crashMarker} ${TOKEN}`)});
					}
				};`
		});
		assertFailureReply(result, GENERIC_REASON, [crashMarker]);
	});
});
