import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { count, createKofraApi, KofraError, serializeExactJson } from '../src/kofra-api';

const TOKEN = 'mock-kofra-api-token-1';
const BASE = 'https://api.kofra.app';
const DATE = '2026-11-19T10:00:00Z';

const bucketSchema = z.object({
	name: z.string(),
	created_at: z.string(),
	stored_bytes: count,
	object_count: count
});

const bucketUsagePage = z.object({
	data: z.array(
		z.object({
			bucket: z.string(),
			stored_bytes: count,
			object_count: count,
			as_of: z.string()
		})
	),
	next_cursor: z.string().nullable()
});

function client(reply: (request: Request) => Response) {
	return createKofraApi({
		token: TOKEN,
		baseUrl: BASE,
		fetch: async (input, init) => reply(new Request(input, init))
	});
}

describe('exact Kofra API boundary', () => {
	it('keeps new counter endpoints exact and rejects invalid spellings before rounding', async () => {
		const valid = `{"data":[{"bucket":"backups","stored_bytes":9007199254740993,"object_count":9223372036854775807,"as_of":"${DATE}"}],"next_cursor":null}`;
		const api = client(() => new Response(valid));
		const parsed = await api.call((sdk) => sdk.usage.buckets()).parse(bucketUsagePage);
		expect(serializeExactJson(parsed)).toBe(valid);

		await Promise.all(
			[
				'9007199254740990.5',
				'9007199254740992.1',
				'9223372036854775808',
				'-1',
				'-1e-400',
				'1e-400',
				'"9007199254740993"'
			].map(async (invalid) => {
				const bad = client(() => new Response(valid.replace('9007199254740993', invalid)));
				await expect(
					bad.call((sdk) => sdk.usage.buckets()).parse(bucketUsagePage),
					invalid
				).rejects.toThrow();
			})
		);
	});

	it('strips unknown fractional fields while preserving malformed counters for rejection', async () => {
		const defaultedBucket = z.object({
			name: z.string(),
			created_at: z.string(),
			stored_bytes: count.default(count.parse(0n)),
			object_count: count
		});
		const malformed = client(
			() =>
				new Response(
					`{"name":"backups","created_at":"${DATE}","stored_bytes":9007199254740990.5,"object_count":0}`
				)
		);
		await expect(
			malformed.call((sdk) => sdk.buckets.get({ bucket: 'backups' })).parse(defaultedBucket)
		).rejects.toThrow();

		const withUnknownFloat = client(
			() =>
				new Response(
					`{"data":[{"bucket":"backups","stored_bytes":9007199254740993,"object_count":1,"as_of":"${DATE}","debug_latency_ms":12.5}],"next_cursor":null}`
				)
		);
		const parsed = await withUnknownFloat.call((sdk) => sdk.usage.buckets()).parse(bucketUsagePage);
		expect(serializeExactJson(parsed)).toBe(
			`{"data":[{"bucket":"backups","stored_bytes":9007199254740993,"object_count":1,"as_of":"${DATE}"}],"next_cursor":null}`
		);
	});

	it('accepts an empty 204 in api.empty and rejects a non-empty reply', async () => {
		await expect(
			client(() => new Response(null, { status: 204 })).empty((sdk) =>
				sdk.buckets.delete({ bucket: 'backups' })
			)
		).resolves.toBeUndefined();
		await expect(
			client(() => Response.json({ dry_run: true })).empty((sdk) =>
				sdk.buckets.delete({ bucket: 'backups', dry_run: true })
			)
		).rejects.toThrow('Expected an empty API response');
	});

	it('surfaces KofraError, executes only the returned call, and rejects forged descriptors', async () => {
		const denied = client(() =>
			Response.json({ code: 'insufficient_scope', status: 403 }, { status: 403 })
		);
		await expect(
			denied.call((sdk) => sdk.usage.buckets()).parse(bucketUsagePage)
		).rejects.toBeInstanceOf(KofraError);

		const urls: string[] = [];
		const bucketJson = `{"name":"backups","created_at":"${DATE}","stored_bytes":9007199254740993,"object_count":1}`;
		const api = client((request) => {
			urls.push(request.url);
			return new Response(bucketJson);
		});
		const parsed = await api
			.call((sdk) => {
				sdk.usage.buckets();
				return sdk.buckets.get({ bucket: 'backups' });
			})
			.parse(bucketSchema);
		expect(serializeExactJson(parsed)).toBe(bucketJson);
		expect(urls).toEqual([`${BASE}/v1/buckets/backups`]);

		await expect(
			api.call((sdk) => ({}) as ReturnType<typeof sdk.buckets.get>).parse(bucketSchema)
		).rejects.toThrow('Expected a Kofra SDK call');
	});
});

function rejectsCounterBypassesAtCompileTime(api: ReturnType<typeof createKofraApi>) {
	const lossyBucketUsage = z.object({
		data: z.array(
			z.object({
				bucket: z.string(),
				stored_bytes: z.number().int().nonnegative(),
				object_count: count,
				as_of: z.string()
			})
		),
		next_cursor: z.string().nullable()
	});
	const unbrandedBigInt = z.object({
		name: z.string(),
		created_at: z.string(),
		stored_bytes: z.bigint(),
		object_count: count
	});
	const signedInt64 = z.object({
		name: z.string(),
		created_at: z.string(),
		stored_bytes: z.int64(),
		object_count: count
	});
	const coercedBigInt = z.object({
		name: z.string(),
		created_at: z.string(),
		stored_bytes: z.coerce.bigint(),
		object_count: count
	});
	const anyCounter = z.object({
		name: z.string(),
		created_at: z.string(),
		stored_bytes: z.any(),
		object_count: count
	});
	const optionalRequiredCounter = z.object({
		name: z.string(),
		created_at: z.string(),
		stored_bytes: count.optional(),
		object_count: count
	});
	const nullableRequiredCounter = z.object({
		name: z.string(),
		created_at: z.string(),
		stored_bytes: count.nullable(),
		object_count: count
	});
	const nonNullableLimit = z.object({
		id: z.string(),
		state: z.enum(['active', 'suspended', 'deleting']),
		access: z.enum(['full', 'read_only', 'none']),
		s3_endpoint: z.string(),
		limits: z.object({
			storage_bytes: count,
			upload_24h_bytes: count.nullable(),
			download_allowance_bytes: count.nullable(),
			active_keys: count
		}),
		suspension: z
			.object({
				mode: z.enum(['read_only', 'blocked']),
				reason: z.enum(['non_payment', 'other']),
				since: z.string()
			})
			.nullable(),
		deletion: z
			.object({
				status: z.enum(['pending_confirmation', 'scheduled']),
				reason: z.enum(['customer', 'non_payment', 'other']),
				requested_at: z.string(),
				confirm_url: z.string().nullable(),
				confirm_by: z.string().nullable(),
				erase_at: z.string().nullable()
			})
			.nullable(),
		created_at: z.string()
	});
	const nonNullableOverLimit = z.object({
		as_of: z.string(),
		stored_bytes: count,
		object_count: count,
		storage_limit_bytes: count.nullable(),
		over_limit: z.object({ since: z.string(), deadline_at: z.string().nullable() }),
		upload_24h: z.object({
			limit_bytes: count.nullable(),
			used_bytes: count,
			remaining_bytes: count.nullable(),
			resets_at: z.string()
		}),
		downloads: z.object({
			period_start: z.string(),
			allowance_bytes: count.nullable(),
			used_bytes: count,
			over_bytes: count
		}),
		open_uploads: z.object({ count, limit: count })
	});
	const nullableTokenExpiry = z.object({
		id: z.string(),
		workspace_id: z.string(),
		scopes: z.array(z.string()),
		buckets: z.array(z.string()).nullable(),
		allowed_ips: z.array(z.string()).nullable(),
		agent: z.boolean(),
		expires_at: z.string().nullable()
	});
	const daysOnly = z.array(
		z.object({
			day: z.string(),
			status: z.enum(['provisional', 'final', 'under_review']),
			peak_stored_bytes: count,
			uploaded_bytes: count,
			downloaded_bytes: count,
			requests_approx: count
		})
	);

	return [
		// @ts-expect-error -- numeric counters must use count, not z.number()
		() => api.call((sdk) => sdk.usage.buckets()).parse(lossyBucketUsage),
		// @ts-expect-error -- numeric counters must use count, not unbounded z.bigint()
		() => api.call((sdk) => sdk.buckets.get({ bucket: 'backups' })).parse(unbrandedBigInt),
		// @ts-expect-error -- numeric counters must use count, not signed z.int64()
		() => api.call((sdk) => sdk.buckets.get({ bucket: 'backups' })).parse(signedInt64),
		// @ts-expect-error -- numeric counters must use count, not string-coercing z.coerce.bigint()
		() => api.call((sdk) => sdk.buckets.get({ bucket: 'backups' })).parse(coercedBigInt),
		// @ts-expect-error -- z.any() must not bypass exact counter type checking
		() => api.call((sdk) => sdk.buckets.get({ bucket: 'backups' })).parse(anyCounter),
		// @ts-expect-error -- required API counters cannot be declared optional
		() => api.call((sdk) => sdk.buckets.get({ bucket: 'backups' })).parse(optionalRequiredCounter),
		// @ts-expect-error -- non-nullable API counters cannot be declared nullable
		() => api.call((sdk) => sdk.buckets.get({ bucket: 'backups' })).parse(nullableRequiredCounter),
		// @ts-expect-error -- nullable API counters must preserve nullability
		() => api.call((sdk) => sdk.account.get()).parse(nonNullableLimit),
		// @ts-expect-error -- nullable containers must preserve nullability
		() => api.call((sdk) => sdk.usage.get({})).parse(nonNullableOverLimit),
		// @ts-expect-error -- non-nullable non-counter fields cannot be declared nullable
		() => api.call((sdk) => sdk.tokens.verify({})).parse(nullableTokenExpiry),
		// @ts-expect-error -- callbacks cannot await or transform the SDK reply
		() => api.call(async (sdk) => (await sdk.usage.days({})).data).parse(daysOnly),
		// @ts-expect-error -- callbacks must return a PendingCall directly, not a Promise
		() => api.call(async (sdk) => sdk.buckets.get({ bucket: 'backups' })).parse(bucketSchema),
		// @ts-expect-error -- callbacks cannot return synthesized objects instead of an SDK call
		() => api.call(() => ({ data: [], next_cursor: null })).parse(bucketUsagePage),
		// @ts-expect-error -- JSON endpoints cannot bypass exact parsing through api.empty
		() => api.empty((sdk) => sdk.usage.buckets())
	];
}
void rejectsCounterBypassesAtCompileTime;
