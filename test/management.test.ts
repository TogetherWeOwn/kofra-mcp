import { afterEach, describe, expect, it, vi } from 'vitest';
import { pagesBySlug } from '../src/content';
import { apiOrigin } from '../src/management';
import { call, connect as connectHttp, type Era } from './helpers';

const TOKEN = 'mock-kofra-api-token-1';
const OTHER_TOKEN = 'mock-kofra-api-token-2';
const AUTH = `Bearer ${TOKEN}`;
const KEY = 'KF00000000000000';
const DATE = '2026-11-19T10:00:00Z';
const BUCKET = { name: 'backups', created_at: DATE, stored_bytes: 0, object_count: 0 };
const USAGE = {
	as_of: DATE,
	stored_bytes: 1024,
	object_count: 1,
	storage_limit_bytes: null,
	over_limit: null,
	upload_24h: { limit_bytes: 4096, used_bytes: 4096, remaining_bytes: 0, resets_at: DATE },
	downloads: { period_start: DATE, allowance_bytes: null, used_bytes: 512, over_bytes: 0 },
	open_uploads: { count: 0, limit: 1000 }
};
// Raw JSON, because JavaScript numbers cannot hold these counters.
const DAY = '2026-11-01';
const BIG_BUCKET = `{"name":"backups","created_at":"${DATE}","stored_bytes":9007199254740993,"object_count":9223372036854775807}`;
const BIG_DAY = `{"day":"${DAY}","status":"final","peak_stored_bytes":9007199254740993,"uploaded_bytes":9007199254740995,"downloaded_bytes":9007199254740997,"requests_approx":9223372036854775807}`;
const BIG_USAGE = `{"as_of":"${DATE}","stored_bytes":9007199254740993,"object_count":9007199254740995,"storage_limit_bytes":9007199254740997,"over_limit":null,"upload_24h":{"limit_bytes":9007199254740999,"used_bytes":9007199254741001,"remaining_bytes":9007199254741003,"resets_at":"${DATE}"},"downloads":{"period_start":"${DATE}","allowance_bytes":9007199254741005,"used_bytes":9007199254741007,"over_bytes":9007199254741009},"open_uploads":{"count":9007199254741011,"limit":9223372036854775807}}`;
const TOKEN_INFO = {
	id: 'tok_01jd3p5d9v1n6z8r0t2v4x6y8a',
	workspace_id: 'ws_test',
	scopes: ['keys:write'],
	buckets: ['backups'],
	allowed_ips: ['192.0.2.0/24'],
	agent: true,
	expires_at: DATE
};

const connect = (era: Era, authorization?: string) =>
	connectHttp(era, undefined, authorization, '/mcp');

function upstream(reply: (request: Request) => Response) {
	const requests: Request[] = [];
	const fetch = vi.fn(async (url, init) => {
		const request = new Request(url, init);
		requests.push(request);
		return reply(request);
	});
	vi.stubGlobal('fetch', fetch);
	return requests;
}

function problem(status: number, code: string) {
	return Response.json({ status, code, detail: `Bearer ${TOKEN}` }, { status });
}

afterEach(() => vi.unstubAllGlobals());

describe.each(['legacy', 'modern'] as const)('management discovery (%s)', (era) => {
	it('requires a bearer header on each HTTP request and ignores the local token env', async () => {
		vi.stubEnv('KOFRA_API_TOKEN', TOKEN);
		const requests = upstream(() => new Response(null, { status: 500 }));
		try {
			const clients = await Promise.all([
				connect(era),
				connect(era, AUTH),
				connect(era, `${AUTH}, Bearer ${OTHER_TOKEN}`),
				connectHttp(era, undefined, AUTH),
				connect(era, `Bearer ${OTHER_TOKEN}`)
			]);
			try {
				for (const client of [clients[0], clients[2], clients[3]]) {
					const result = await client.listTools();
					expect(result.tools.map((tool) => tool.name)).toEqual(['docs_search', 'docs_read']);
					expect(client.getInstructions()).toContain('call docs_read with slug ai-agents');
					expect(client.getInstructions()).toContain('call docs_read with slug first-call');
					expect(client.getInstructions()).not.toContain('use whoami');
				}
				const recovery = await clients[0].callTool({
					name: 'docs_read',
					arguments: { slug: 'first-call' }
				});
				expect(recovery.structuredContent).toMatchObject({
					text: expect.stringContaining('## Verify the first bucket read'),
					truncated: false
				});
				expect(clients[1].getInstructions()).toContain('use whoami to verify the workspace');
				expect(clients[1].getInstructions()).toContain(
					'then call usage_current for current limits'
				);
				const guide = await clients[0].callTool({
					name: 'docs_read',
					arguments: { slug: 'ai-agents' }
				});
				expect(guide.structuredContent).toMatchObject({
					text: expect.stringContaining('### Read-only usage quickstart'),
					truncated: false
				});
				const { text: guideText } = guide.structuredContent as { text: string };
				expect(guideText).toBe(pagesBySlug.get('ai-agents')?.text);
				const parts = guide.content.map((part) => {
					if (part.type !== 'text') throw new Error('Expected guide text');
					return part.text;
				});
				expect(parts.join('')).toBe(guideText);
				const quickstart = guideText
					.split('### Read-only usage quickstart\n')[1]
					?.split('\n### ')[0];
				expect(quickstart).toContain('with only `usage:read`');
				expect(quickstart).toContain('Call `whoami` with `{}`');
				expect(quickstart).toContain('Call `usage_current` with `{}`');
				expect(quickstart).toContain('Call `usage_get` with the UTC dates');
				expect(quickstart).toContain('Kofra keeps daily usage rows for 400 days');
				const { tools } = await clients[1].listTools();
				for (const { name } of tools) {
					expect(guideText, `Document ${name} in content/docs/ai-agents.md`).toContain(
						`\`${name}\``
					);
				}
				expect((await clients[4].listTools()).tools).toEqual(tools);
				expect(tools.map((tool) => tool.name)).toEqual([
					'docs_search',
					'docs_read',
					'buckets_list',
					'bucket_get',
					'bucket_create',
					'bucket_delete',
					'keys_list',
					'key_create',
					'key_rotate',
					'key_revoke',
					'usage_current',
					'usage_get',
					'whoami'
				]);
				expect(tools.find((tool) => tool.name === 'bucket_delete')?.annotations).toMatchObject({
					readOnlyHint: false,
					destructiveHint: true,
					openWorldHint: true
				});
				expect(tools.find((tool) => tool.name === 'bucket_create')?.annotations).toMatchObject({
					readOnlyHint: false,
					destructiveHint: false,
					idempotentHint: false
				});
				expect(tools.find((tool) => tool.name === 'usage_get')?.annotations?.readOnlyHint).toBe(
					true
				);
				expect(tools.find((tool) => tool.name === 'usage_current')?.annotations).toMatchObject({
					readOnlyHint: true,
					destructiveHint: false,
					idempotentHint: true
				});
				expect(requests).toHaveLength(0);
			} finally {
				await Promise.all(clients.map((client) => client.close()));
			}
		} finally {
			vi.unstubAllEnvs();
		}
	});
});

describe('management tool execution', () => {
	it.each([
		[429, 'Kofra is limiting requests. Wait before retrying this read once.'],
		[502, 'Kofra is temporarily unavailable. Wait briefly, then retry this read once.'],
		[503, 'Kofra is temporarily unavailable. Wait briefly, then retry this read once.'],
		[504, 'Kofra is temporarily unavailable. Wait briefly, then retry this read once.'],
		[500, 'Kofra API did not complete this read. If the issue persists, contact Kofra support.']
	])(
		'gives read-specific recovery for an unrecognised API error with status %i',
		async (status, text) => {
			const requests = upstream(() => problem(status, 'unknown_upstream_error'));
			const client = await connect('modern', AUTH);
			try {
				const read = await client.callTool({ name: 'usage_current', arguments: {} });
				const write = await client.callTool({
					name: 'bucket_create',
					arguments: { name: 'backups' }
				});
				expect(write).toMatchObject({
					isError: true,
					content: [
						{
							type: 'text',
							text: 'Kofra API did not complete the request. Check the current state before retrying a write.'
						}
					]
				});
				expect(read).toMatchObject({ isError: true, content: [{ type: 'text', text }] });
				expect(requests.map((request) => request.method)).toEqual(['GET', 'POST']);
			} finally {
				await client.close();
			}
		}
	);

	it.each([
		[429, '89', true],
		[503, '97', true],
		[429, '89', false],
		[503, '97', false],
		[429, undefined, false],
		[503, undefined, false]
	] as const)(
		'respects retryability for an unfamiliar %i problem with Retry-After %s and retryable=%s',
		async (status, delay, retryable) => {
			const requests = upstream(() =>
				Response.json(
					{ status, code: 'temporary_queue_limit', retryable, detail: TOKEN },
					{ status, headers: delay ? { 'Retry-After': delay } : {} }
				)
			);
			const client = await connect('modern', AUTH);
			try {
				const result = await client.callTool({ name: 'usage_current', arguments: {} });
				expect(result.isError).toBe(true);
				expect(result.content).toEqual([
					{
						type: 'text',
						text: retryable
							? expect.stringContaining(`Retry-After is ${delay} seconds.`)
							: expect.not.stringMatching(/retry|try again/i)
					}
				]);
				expect(JSON.stringify(result)).not.toContain(TOKEN);
				expect(requests).toHaveLength(1);
			} finally {
				await client.close();
			}
		}
	);

	it('reports only valid Retry-After seconds for the matching call', async () => {
		const requests = upstream((request) => {
			const read = request.method === 'GET';
			const response = read ? problem(429, 'rate_limited') : problem(409, 'idempotency_key_in_use');
			response.headers.set(
				'Retry-After',
				read ? '37' : (request.headers.get('Idempotency-Key') ?? '')
			);
			return response;
		});
		const client = await connect('modern', AUTH);
		try {
			const write = (value: string) =>
				client.callTool({
					name: 'bucket_create',
					arguments: { name: 'backups', idempotency_key: value }
				});
			const [read, busy, malformed] = await Promise.all([
				client.callTool({ name: 'usage_current', arguments: {} }),
				write('13'),
				write('13-private-marker')
			]);
			expect(read.content).toEqual([{ type: 'text', text: expect.stringContaining('37 seconds') }]);
			expect(busy.content).toEqual([{ type: 'text', text: expect.stringContaining('13 seconds') }]);
			expect(JSON.stringify(malformed)).not.toMatch(/private-marker|13 seconds|37 seconds/);
			expect(requests).toHaveLength(3);
		} finally {
			await client.close();
		}
	});

	it('quotes a well-formed Kofra request ID in errors so support can trace them', async () => {
		const ID = 'req_01jd3k9v6q2m8x4t7r5n0b1c2d';
		const withId = (status: number, code: string, requestId: string) =>
			Response.json({ status, code, detail: `Bearer ${TOKEN}`, request_id: requestId }, { status });
		const replies = [
			withId(500, 'internal_error', ID),
			withId(500, 'unknown_upstream_error', ID),
			withId(409, 'unknown_upstream_error', ID),
			new Response('Bad gateway', { status: 502, headers: { 'Kofra-Request-Id': ID } }),
			withId(500, 'internal_error', ID.toUpperCase()),
			withId(500, 'internal_error', `${ID}0`),
			withId(500, 'internal_error', `req_${TOKEN}`),
			withId(500, 'internal_error', `${ID} Bearer ${TOKEN}`),
			new Response('Bad gateway', { status: 502 })
		];
		upstream(() => replies.shift() ?? new Response(null, { status: 500 }));
		const client = await connect('modern', AUTH);
		const text = async (name: string, args: Record<string, unknown> = {}) => {
			const result = await client.callTool({ name, arguments: args });
			expect(result.isError).toBe(true);
			return (result.content as { text: string }[])[0]?.text ?? '';
		};
		try {
			const suffix = ` Kofra request ID: ${ID}.`;
			const internal = await text('usage_current');
			expect(internal).toMatch(/^internal_error: .*request_id.*\.$/);
			expect(internal.endsWith(suffix)).toBe(true);
			expect(await text('whoami')).toBe(
				`Kofra API did not complete this read. If the issue persists, contact Kofra support.${suffix}`
			);
			expect(await text('bucket_create', { name: 'backups' })).toBe(
				`Kofra API did not complete the request. Check the current state before retrying a write.${suffix}`
			);
			expect(await text('buckets_list')).toBe(
				`Kofra is temporarily unavailable. Wait briefly, then retry this read once.${suffix}`
			);
			for (let i = 0; i < 5; i++) {
				const rejected = await text('usage_current');
				expect(rejected).not.toContain('request ID');
				expect(rejected).not.toContain(TOKEN);
			}
		} finally {
			await client.close();
		}
	});

	it('points read-only accounts to Billing and the plans guide', async () => {
		const ID = 'req_01jd3k9v6q2m8x4t7r5n0b1c2d';
		const replies = [
			Response.json(
				{ status: 403, code: 'account_read_only', detail: `Bearer ${TOKEN}`, request_id: ID },
				{ status: 403 }
			),
			problem(409, 'bucket_limit_reached')
		];
		upstream(() => replies.shift() ?? new Response(null, { status: 500 }));
		const client = await connect('modern', AUTH);
		const create = async () => {
			const result = await client.callTool({
				name: 'bucket_create',
				arguments: { name: 'backups' }
			});
			expect(result.isError).toBe(true);
			return (result.content as { text: string }[])[0]?.text ?? '';
		};
		try {
			const readOnly = await create();
			expect(readOnly).toMatch(/^account_read_only: Account is read-only\. Resolve the reason /);
			expect(readOnly).toContain(
				'(often a payment); writes work again as soon as the account is active. If the reason is a payment, anyone who can manage billing, or a workspace Owner, can settle it in Billing at https://console.kofra.app/billing. For plans and billing steps, call docs_read with slug storage-plans.'
			);
			expect(readOnly.endsWith(`slug storage-plans. Kofra request ID: ${ID}.`)).toBe(true);
			expect(readOnly).not.toContain(TOKEN);
			const limit = await create();
			expect(limit).toBe(
				'bucket_limit_reached: Too many buckets. Delete a bucket you no longer use, then create the new one.'
			);
			const plans = await client.callTool({
				name: 'docs_read',
				arguments: { slug: 'storage-plans' }
			});
			expect(plans.structuredContent).toMatchObject({
				text: expect.stringContaining('https://console.kofra.app/billing')
			});
		} finally {
			await client.close();
		}
	});

	it('isolates concurrent calls and sends credentials only to the API', async () => {
		const requests = upstream((request) =>
			request.headers.get('Authorization') === AUTH
				? Response.json({ data: [BUCKET], next_cursor: null, token: TOKEN })
				: problem(403, 'insufficient_scope')
		);
		const [allowed, denied] = await Promise.all([
			connect('modern', AUTH),
			connect('modern', `Bearer ${OTHER_TOKEN}`)
		]);
		try {
			const [ok, error] = await Promise.all([
				allowed.callTool({ name: 'buckets_list', arguments: { limit: 1, cursor: 'next-page' } }),
				denied.callTool({ name: 'buckets_list', arguments: {} })
			]);
			expect(ok).toMatchObject({
				content: [{ type: 'text', text: JSON.stringify({ data: [BUCKET], next_cursor: null }) }]
			});
			expect(error).toMatchObject({
				isError: true,
				content: [{ type: 'text', text: expect.stringContaining('insufficient_scope') }]
			});
			expect(JSON.stringify([ok, error])).not.toContain('mock-kofra-api-token-');
			expect(requests.map((r) => r.headers.get('Authorization')).sort()).toEqual([
				AUTH,
				`Bearer ${OTHER_TOKEN}`
			]);
			const request = requests.find((r) => r.headers.get('Authorization') === AUTH);
			expect(request?.url).toBe('https://api.kofra.app/v1/buckets?limit=1&cursor=next-page');
			expect(request?.redirect).toBe('manual');
			expect(request?.cache).toBe('no-store');
		} finally {
			await Promise.all([allowed.close(), denied.close()]);
		}
	});

	it('refuses a response that echoes the caller token in a field it would return', async () => {
		upstream(() =>
			Response.json({
				data: [{ id: KEY, name: TOKEN, grants: [], created_at: DATE, last_used_at: null }],
				next_cursor: null
			})
		);
		const client = await connect('modern', AUTH);
		try {
			const listed = await client.callTool({ name: 'keys_list', arguments: {} });
			expect(listed.isError).toBe(true);
			expect(JSON.stringify(listed)).not.toContain(TOKEN);
		} finally {
			await client.close();
		}
	});

	it.each([200, 202, 204])('confirms deletes only on 204 for an empty HTTP %i', async (status) => {
		const requests = upstream(() => new Response(null, { status }));
		const client = await connect('modern', AUTH);
		try {
			const removed = await client.callTool({
				name: 'bucket_delete',
				arguments: { bucket: 'backups', confirm: true }
			});
			const revoked = await client.callTool({
				name: 'key_revoke',
				arguments: { key_id: KEY, confirm: true }
			});
			expect(requests.map((request) => request.method)).toEqual(['DELETE', 'DELETE']);
			expect(Boolean(removed.isError)).toBe(status !== 204);
			expect(Boolean(revoked.isError)).toBe(status !== 204);
		} finally {
			await client.close();
		}
	});

	it('gets and creates buckets, and lets the API enforce non-empty and console approval rules', async () => {
		const requests = upstream((r) => {
			if (r.method === 'POST') return Response.json(BUCKET, { status: 201 });
			if (r.method === 'GET') return Response.json(BUCKET);
			if (r.url.endsWith('/non-empty')) return problem(409, 'bucket_not_empty');
			return problem(403, 'confirmation_required');
		});
		const client = await connect('legacy', AUTH);
		const tool = (name: string, args: Record<string, unknown> = {}) =>
			client.callTool({ name, arguments: args });
		try {
			const missing = await tool('bucket_delete', { bucket: 'backups' });
			const declined = await tool('bucket_delete', { bucket: 'backups', confirm: false });
			const unsupportedForce = await tool('bucket_delete', {
				bucket: 'backups',
				confirm: true,
				force: true
			});
			for (const response of [missing, declined, unsupportedForce])
				expect(response.isError).toBe(true);
			expect(requests).toHaveLength(0);
			const created = await tool('bucket_create', {
				name: 'backups',
				idempotency_key: 'create-backups'
			});
			const read = await tool('bucket_get', { bucket: 'backups' });
			expect(created.content).toEqual(read.content);
			expect(created.isError).toBeFalsy();
			const nonempty = await tool('bucket_delete', { bucket: 'non-empty', confirm: true });
			const gated = await tool('bucket_delete', { bucket: 'backups', confirm: true });
			expect(JSON.stringify(nonempty)).toContain('bucket_not_empty');
			expect(JSON.stringify(gated)).toContain('confirmation_required');
			expect(nonempty.isError && gated.isError).toBe(true);
			expect(requests.map(({ method, url }) => [method, new URL(url).pathname])).toEqual([
				['POST', '/v1/buckets'],
				['GET', '/v1/buckets/backups'],
				['DELETE', '/v1/buckets/non-empty'],
				['DELETE', '/v1/buckets/backups']
			]);
			expect(requests[0]?.headers.get('Idempotency-Key')).toBe('create-backups');
			expect(await requests[0]?.json()).toEqual({ name: 'backups' });
		} finally {
			await client.close();
		}
	});

	it('lists and revokes keys while keeping secrets and console handoffs out of write calls', async () => {
		const label = '🪣'.repeat(64);
		const requests = upstream((r) => {
			if (r.method === 'DELETE') return new Response(null, { status: 204 });
			if (r.url.endsWith('/verify')) return Response.json({ ...TOKEN_INFO, token: TOKEN });
			return Response.json({
				data: [
					{
						id: KEY,
						name: 'safe\u202ename',
						grants: [{ bucket: 'backups', access: 'read' }],
						created_at: DATE,
						last_used_at: null,
						secret_access_key: 's3-test-secret'
					},
					{
						id: `${KEY.slice(0, -1)}C`,
						name: label,
						grants: [{ bucket: 'backups', access: 'read' }],
						created_at: DATE,
						last_used_at: null
					}
				],
				next_cursor: null
			});
		});
		const client = await connect('modern', AUTH);
		const tool = (name: string, args: Record<string, unknown> = {}) =>
			client.callTool({ name, arguments: args });
		try {
			const listed = await tool('keys_list');
			expect(listed.content).toEqual([{ type: 'text', text: expect.stringContaining('safename') }]);
			expect(JSON.stringify(listed)).toContain(label);
			expect(JSON.stringify(listed)).not.toContain('s3-test-secret');
			const create = await tool('key_create', {
				name: label,
				grants: [{ bucket: 'backups', access: 'read' }]
			});
			const rotate = await tool('key_rotate', { key_id: KEY });
			const info = await tool('whoami');
			expect(create.content).toEqual([
				{ type: 'text', text: expect.stringContaining('https://console.kofra.app/keys/new') }
			]);
			expect(rotate.content).toEqual([
				{ type: 'text', text: expect.stringContaining('https://console.kofra.app/keys') }
			]);
			expect(create.isError && rotate.isError).toBe(true);
			expect(info.content).toEqual([{ type: 'text', text: JSON.stringify(TOKEN_INFO) }]);
			expect((await tool('key_revoke', { key_id: KEY, confirm: false })).isError).toBe(true);
			const revoked = await tool('key_revoke', { key_id: KEY, confirm: true });
			expect(revoked.content).toEqual([
				{ type: 'text', text: JSON.stringify({ revoked: true, key_id: KEY }) }
			]);
			expect(requests.map(({ method, url }) => [method, new URL(url).pathname])).toEqual([
				['GET', '/v1/keys'],
				['GET', '/v1/tokens/verify'],
				['GET', '/v1/tokens/verify'],
				['GET', '/v1/tokens/verify'],
				['DELETE', `/v1/keys/${KEY}`]
			]);
		} finally {
			await client.close();
		}
	});

	it.each([
		['the intended ID', KEY, []],
		['a mistyped ID', `${KEY.slice(0, -1)}1`, [KEY]]
	])(
		'explains a repeated revoke of %s without offering another key',
		async (_case, keyId, stillActive) => {
			const other = `${KEY.slice(0, -1)}C`;
			const active = new Set([KEY, other]);
			const requests = upstream((request) => {
				const revoked = active.delete(new URL(request.url).pathname.split('/').at(-1) ?? '');
				if (requests.length === 1) throw new TypeError('connection lost before the answer');
				return revoked ? new Response(null, { status: 204 }) : problem(404, 'key_not_found');
			});
			const client = await connect('modern', AUTH);
			const revoke = async () => {
				const result = await client.callTool({
					name: 'key_revoke',
					arguments: { key_id: keyId, confirm: true }
				});
				expect(result.isError).toBe(true);
				return (result.content as { text: string }[])[0]?.text ?? '';
			};
			try {
				expect(await revoke()).toContain('Check the current state before retrying a write.');
				const repeated = await revoke();
				expect([...active]).toEqual([...stillActive, other]);
				expect(repeated).toMatch(/^key_not_found: .* No active key has this ID\./);
				expect(repeated).toContain(
					'If this is the exact ID of a key in this workspace and you repeated a key_revoke that gave no clear result, the key is already revoked.'
				);
				expect(repeated).toContain('the key you meant may still be active.');
				expect(repeated).toContain('Do not revoke a different key unless the user approves it.');
				expect(repeated).not.toContain('use one of the returned IDs');
			} finally {
				await client.close();
			}
		}
	);

	it('reads current usage in one scoped GET and preserves reported limits, nulls and zero', async () => {
		const snapshot = {
			...USAGE,
			storage_limit_bytes: 512,
			over_limit: { since: DATE, deadline_at: null },
			upload_24h: { ...USAGE.upload_24h, limit_bytes: null, remaining_bytes: null },
			downloads: { ...USAGE.downloads, allowance_bytes: 4096 }
		};
		const requests = upstream((request) => {
			if (request.headers.get('Authorization') !== AUTH) return problem(403, 'insufficient_scope');
			const usage = requests.length === 1 ? USAGE : snapshot;
			return Response.json({ ...usage, upload_24h: { ...usage.upload_24h, extra: TOKEN } });
		});
		const [allowed, denied] = await Promise.all([
			connect('modern', AUTH),
			connect('modern', `Bearer ${OTHER_TOKEN}`)
		]);
		try {
			const input = { name: 'usage_current', arguments: {} };
			for (const expected of [USAGE, snapshot]) {
				const result = await allowed.callTool(input);
				expect(result.isError).toBeUndefined();
				const item = result.content?.[0];
				if (item?.type !== 'text') throw new Error('Expected a usage snapshot');
				expect(JSON.parse(item.text)).toEqual(expected);
			}
			const result = await denied.callTool(input);
			expect(result).toMatchObject({
				isError: true,
				content: [{ type: 'text', text: expect.stringContaining('insufficient_scope') }]
			});
			expect(JSON.stringify(result)).not.toContain(TOKEN);
			expect(requests.map(({ method, url }) => [method, url])).toEqual(
				Array.from({ length: 3 }, () => ['GET', 'https://api.kofra.app/v1/usage'])
			);
		} finally {
			await Promise.all([allowed.close(), denied.close()]);
		}
	});

	it.each([
		['1e16', '10000000000000000'],
		['9007199254740992', '9007199254740992'],
		['9007199254740992.0', '9007199254740992'],
		['9007199254740993', '9007199254740993'],
		['9223372036854775807', '9223372036854775807'],
		['9.223372036854775807e18', '9223372036854775807'],
		['9223372036854775808', undefined],
		['9007199254740992.1', undefined],
		['9007199254740990.5', undefined],
		['-1e-400', undefined],
		['"9007199254740993"', undefined]
	] as const)('checks the exact storage limit %s before rounding', async (value, expected) => {
		const body = JSON.stringify(USAGE).replace(
			'"storage_limit_bytes":null',
			`"storage_limit_bytes":${value}`
		);
		upstream(() => new Response(body));
		const client = await connect('modern', AUTH);
		try {
			const result = await client.callTool({ name: 'usage_current', arguments: {} });
			expect(Boolean(result.isError)).toBe(expected === undefined);
			if (expected !== undefined) {
				const [part] = result.content;
				if (part?.type !== 'text') throw new Error('Expected a usage snapshot');
				expect(part.text).toContain(`"storage_limit_bytes":${expected},`);
			}
		} finally {
			await client.close();
		}
	});

	it('preserves exact usage counters alongside a null storage limit', async () => {
		const body = JSON.stringify(USAGE)
			.replace('"stored_bytes":1024', '"stored_bytes":9007199254740993')
			.replace('"used_bytes":512', '"used_bytes":9.007199254740993e15');
		upstream(() => new Response(body));
		const client = await connect('modern', AUTH);
		try {
			const result = await client.callTool({ name: 'usage_current', arguments: {} });
			const [part] = result.content;
			if (part?.type !== 'text') throw new Error('Expected a usage snapshot');
			expect(part.text).toContain('"stored_bytes":9007199254740993,');
			expect(part.text).toContain('"used_bytes":9007199254740993,');
			expect(part.text).toContain('"storage_limit_bytes":null,');
		} finally {
			await client.close();
		}
	});

	it.each([
		['bucket_get', { bucket: 'backups' }, BIG_BUCKET, 2, 'did not complete this read'],
		[
			'buckets_list',
			{},
			`{"data":[${BIG_BUCKET}],"next_cursor":null}`,
			2,
			'did not complete this read'
		],
		['bucket_create', { name: 'backups' }, BIG_BUCKET, 2, 'did not complete the request'],
		[
			'usage_get',
			{ start_date: DAY, end_date: DAY },
			`{"data":[${BIG_DAY}],"next_cursor":null}`,
			4,
			'did not complete this read'
		],
		['usage_current', {}, BIG_USAGE, 11, 'did not complete this read']
	])(
		'returns exact int64 counters from %s until access is refused',
		async (name, args, body, expectedCounters, failureText) => {
			let reply = () => new Response(body);
			upstream(() => reply());
			const client = await connect('modern', AUTH);
			const read = async () => {
				const result = await client.callTool({ name, arguments: args });
				const [part] = result.content;
				if (part?.type !== 'text') throw new Error('Expected a text result');
				return { isError: Boolean(result.isError), text: part.text };
			};
			try {
				expect(await read()).toEqual({ isError: false, text: body });
				const counters = body.match(/(?<=:)\d{16,}/g) ?? [];
				expect(counters).toHaveLength(expectedCounters);
				for (const counter of counters) {
					for (const invalid of [
						'9223372036854775808',
						'9007199254740990.5',
						'-1',
						`"${counter}"`
					]) {
						reply = () => new Response(body.replace(`:${counter}`, `:${invalid}`));
						expect(await read(), `${counter} as ${invalid}`).toEqual({
							isError: true,
							text: expect.stringContaining(failureText)
						});
					}
				}
				for (const [status, code] of [
					[403, 'insufficient_scope'],
					[401, 'unauthenticated']
				] as const) {
					reply = () => problem(status, code);
					const refused = await read();
					expect(refused).toEqual({ isError: true, text: expect.stringMatching(`^${code}: `) });
					expect(refused.text).not.toMatch(/\d{16}|mock-kofra-api-token/);
				}
			} finally {
				await client.close();
			}
		}
	);

	it('converts an inclusive UTC range to the upstream cursor API and truncates it at the end date', async () => {
		const day = {
			status: 'final',
			peak_stored_bytes: 909,
			downloaded_bytes: 808,
			uploaded_bytes: 707,
			requests_approx: 5
		};
		const requests = upstream((r) => {
			const days = new URL(r.url).searchParams.has('cursor')
				? ['2026-11-02', '2026-11-03']
				: ['2026-11-01'];
			return Response.json({
				data: days.map((date) => ({ day: date, ...day })),
				next_cursor: 'abc'
			});
		});
		const client = await connect('modern', AUTH);
		try {
			const range = { start_date: '2026-11-01', end_date: '2026-11-02', limit: 2 };
			const page = await client.callTool({ name: 'usage_get', arguments: range });
			const next = await client.callTool({
				name: 'usage_get',
				arguments: { ...range, cursor: 'abc' }
			});
			expect(page.content).toEqual([
				{ type: 'text', text: expect.stringContaining('"next_cursor":"abc"') }
			]);
			expect(next.content).toEqual([
				{ type: 'text', text: expect.stringContaining('"next_cursor":null') }
			]);
			expect(JSON.stringify(next)).toContain('2026-11-02');
			expect(JSON.stringify(next)).not.toContain('2026-11-03');
			expect(requests.map((r) => r.url)).toEqual([
				'https://api.kofra.app/v1/usage/days?after=2026-10-31&limit=2',
				'https://api.kofra.app/v1/usage/days?after=2026-10-31&limit=2&cursor=abc'
			]);
		} finally {
			await client.close();
		}
	});

	it.each(['legacy', 'modern'] as const)(
		'fetches one upstream row for a one-day range (%s)',
		async (era) => {
			const totals = {
				status: 'provisional',
				peak_stored_bytes: 10,
				uploaded_bytes: 20,
				downloaded_bytes: 30,
				requests_approx: 5
			};
			const days = Array.from({ length: 60 }, (_, offset) => ({
				day: new Date(Date.UTC(2026, 10, offset + 1)).toISOString().slice(0, 10),
				...totals
			})).filter(({ day }) => day !== '2026-11-02');
			const requests = upstream(({ url }) => {
				const params = new URL(url).searchParams;
				const after = params.get('after') ?? '';
				const available = days.filter(({ day }) => day > after);
				const limit = Number(params.get('limit') ?? 50);
				return Response.json({
					data: available.slice(0, limit),
					next_cursor: available.length > limit ? 'more-days' : null
				});
			});
			const client = await connect(era, AUTH);
			try {
				for (const [date, data] of [
					['2026-11-01', [days[0]]],
					['2026-11-02', []]
				] as const) {
					const response = await client.callTool({
						name: 'usage_get',
						arguments: { start_date: date, end_date: date }
					});
					expect(response.content).toEqual([
						{ type: 'text', text: JSON.stringify({ data, next_cursor: null }) }
					]);
				}
				expect(requests.map(({ url }) => new URL(url).searchParams.get('limit'))).toEqual([
					'1',
					'1'
				]);
			} finally {
				await client.close();
			}
		}
	);

	it('never caches MCP responses over HTTP', async () => {
		const response = await call('/mcp', {
			method: 'POST',
			headers: {
				Authorization: AUTH,
				'Content-Type': 'application/json',
				Accept: 'application/json, text/event-stream'
			},
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: {
					protocolVersion: '2025-06-18',
					capabilities: {},
					clientInfo: { name: 'raw', version: '0' }
				}
			})
		});
		expect(response.status).toBe(200);
		expect(response.headers.get('Cache-Control')).toBe('no-store');
		expect(response.headers.get('Vary')).toContain('Authorization');
		await response.body?.cancel();
	});
});

describe('deployment API origin', () => {
	it('allows only the production and staging Kofra API origins', () => {
		expect(apiOrigin({})).toBe('https://api.kofra.app');
		expect(apiOrigin(undefined)).toBe('https://api.kofra.app');
		expect(apiOrigin({ KOFRA_API_ORIGIN: 'https://api.kofra.app' })).toBe('https://api.kofra.app');
		expect(apiOrigin({ KOFRA_API_ORIGIN: 'https://api-staging.kofra.app' })).toBe(
			'https://api-staging.kofra.app'
		);
		for (const value of [
			'',
			'https://api.kofra.app/',
			'http://api.kofra.app',
			'https://api.kofra.app.example',
			'https://example.com',
			42
		]) {
			expect(apiOrigin({ KOFRA_API_ORIGIN: value })).toBeUndefined();
		}
	});

	it('sends workspace calls to the staging API a deployment names', async () => {
		const requests = upstream(() => Response.json(TOKEN_INFO));
		const env = { KOFRA_API_ORIGIN: 'https://api-staging.kofra.app' };
		const client = await connectHttp('modern', undefined, AUTH, '/mcp', env);
		try {
			await client.callTool({ name: 'whoami', arguments: {} });
			expect(requests.map((r) => r.url)).toEqual([
				'https://api-staging.kofra.app/v1/tokens/verify'
			]);
		} finally {
			await client.close();
		}
	});

	it('refuses the workspace endpoint when the deployment names another origin', async () => {
		const requests = upstream(() => new Response(null, { status: 500 }));
		const response = await call(
			'/mcp',
			{
				method: 'POST',
				headers: { Authorization: AUTH, Origin: 'https://console.kofra.app' },
				body: '{}'
			},
			{ KOFRA_API_ORIGIN: 'https://example.com' }
		);
		expect(response.status).toBe(503);
		expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://console.kofra.app');
		await response.body?.cancel();
		expect(requests).toEqual([]);
		const docs = await call('/llms.txt', undefined, { KOFRA_API_ORIGIN: 'https://example.com' });
		expect(docs.status).toBe(200);
		await docs.body?.cancel();
	});
});
