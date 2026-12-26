import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { errorsByCode } from './content';
import {
	count,
	createKofraApi,
	KofraError,
	serializeExactJson,
	type CallOptions
} from './kofra-api';
import { stripControls } from './sanitize';
import { cacheToolSchema, registerTool } from './tool-schema';

export const API_ORIGIN = 'https://api.kofra.app';
const API_ORIGINS: ReadonlySet<string> = new Set([API_ORIGIN, 'https://api-staging.kofra.app']);
const API_TIMEOUT_MS = 15_000;
const MAX_API_BYTES = 2 * 1024 * 1024;
const MAX_PAGE_SIZE = 200;
const DEFAULT_USAGE_PAGE_SIZE = 50;
const UTC_DAY_MS = 86_400_000;

export function parseToken(value: string | null | undefined): string | undefined {
	if (value && value.length <= 512 && /^[A-Za-z0-9._~+/-]+=*$/.test(value)) return value;
}

export function apiOrigin(env: unknown): string | undefined {
	const value =
		typeof env === 'object' && env !== null
			? (env as { KOFRA_API_ORIGIN?: unknown }).KOFRA_API_ORIGIN
			: undefined;
	if (value === undefined) return API_ORIGIN;
	return typeof value === 'string' && API_ORIGINS.has(value) ? value : undefined;
}

export function bearerToken(request?: Request): string | undefined {
	const header = request?.headers.get('Authorization');
	return parseToken(header?.match(/^Bearer +([^ ]+)$/i)?.[1]);
}

// Keep the SDK's manual redirect mode. Workerd supports manual and follow.
export async function boundedApiResponse(
	response: Response,
	method: string | undefined
): Promise<Response> {
	// The SDK returns undefined for every empty 2xx, but only 204 confirms a DELETE.
	if (method === 'DELETE' && response.ok && response.status !== 204) {
		await response.body?.cancel();
		throw new Error('Unconfirmed deletion');
	}
	if (!response.body) return response;
	let bytes = 0;
	const bounded = response.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				bytes += chunk.byteLength;
				if (bytes > MAX_API_BYTES) throw new Error('Kofra API response exceeds the size limit');
				controller.enqueue(chunk);
			}
		})
	);
	const body = await new Response(bounded).arrayBuffer();
	return new Response(body, { status: response.status, headers: response.headers });
}

const READ = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: true
};
const CREATE = {
	readOnlyHint: false,
	destructiveHint: false,
	idempotentHint: false,
	openWorldHint: true
};
const DELETE = {
	readOnlyHint: false,
	destructiveHint: true,
	idempotentHint: true,
	openWorldHint: true
};

const bucketName = z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/);
const keyId = z.string().regex(/^[A-Z0-9]{16,128}$/);
const timestamp = z.iso.datetime({ offset: true });
const date = z.iso.date().refine((value) => value >= '0001-01-01');
const opaqueCursor = z
	.string()
	.min(1)
	.max(2048)
	.refine((value) => {
		return value === stripControls(value) && !/[\n\t]/.test(value);
	});
const paging = z.strictObject({
	limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
	cursor: opaqueCursor.optional().describe('Pass next_cursor from the previous page unchanged.')
});
const requestKey = z
	.string()
	.regex(/^[!-~]{1,255}$/)
	.optional()
	.describe('Reuse the same idempotency key when retrying the same write.');

const bucket = z.object({
	name: bucketName,
	created_at: timestamp,
	stored_bytes: count,
	object_count: count
});
const grant = z.object({ bucket: bucketName, access: z.enum(['read', 'read_write']) });
// The API's JSON Schema measures Unicode code points, not UTF-16 code units.
const keyName = z
	.string()
	.refine((value) => value.length <= 128 && [...value].length <= 64, 'Use at most 64 characters.');
const key = z.object({
	id: keyId,
	name: keyName.transform(stripControls).nullable(),
	grants: z.array(grant).max(32),
	created_at: timestamp,
	last_used_at: timestamp.nullable()
});
const currentUsage = z.object({
	as_of: timestamp,
	stored_bytes: count,
	object_count: count,
	storage_limit_bytes: count.nullable(),
	over_limit: z.object({ since: timestamp, deadline_at: timestamp.nullable() }).nullable(),
	upload_24h: z.object({
		limit_bytes: count.nullable(),
		used_bytes: count,
		remaining_bytes: count.nullable(),
		resets_at: timestamp
	}),
	downloads: z.object({
		period_start: timestamp,
		allowance_bytes: count.nullable(),
		used_bytes: count,
		over_bytes: count
	}),
	open_uploads: z.object({ count, limit: count })
});
const usageDay = z.object({
	day: date,
	status: z.enum(['provisional', 'final', 'under_review']),
	peak_stored_bytes: count,
	uploaded_bytes: count,
	downloaded_bytes: count,
	requests_approx: count
});
const page = <Row extends z.ZodType>(row: Row) =>
	z.object({
		data: z.array(row).max(MAX_PAGE_SIZE),
		next_cursor: opaqueCursor.nullable()
	});
const usagePage = page(usageDay);
const tokenInfo = z.object({
	id: z.string().regex(/^tok_[0-9a-z]{26}$/),
	workspace_id: z.string().regex(/^ws_[0-9a-z]{1,64}$/),
	scopes: z
		.array(
			z
				.string()
				.regex(/^[a-z_]+:[a-z_]+$/)
				.max(64)
		)
		.max(64),
	buckets: z.array(bucketName).max(32).nullable(),
	allowed_ips: z
		.array(
			z
				.string()
				.min(2)
				.max(49)
				.regex(/^[0-9A-Fa-f:.]+(?:\/[0-9]{1,3})?$/)
		)
		.max(32)
		.nullable(),
	agent: z.boolean(),
	expires_at: timestamp
});

const createKeyInput = cacheToolSchema(
	z.strictObject({
		name: keyName.min(1).optional(),
		grants: z
			.array(grant.strict())
			.min(1)
			.max(32)
			.refine(
				(grants) => new Set(grants.map(({ bucket }) => bucket)).size === grants.length,
				'List each bucket at most once.'
			)
	})
);

const emptyInput = cacheToolSchema(z.strictObject({}));
const pagingInput = cacheToolSchema(paging);
const getBucketInput = cacheToolSchema(z.strictObject({ bucket: bucketName }));
const createBucketInput = cacheToolSchema(
	z.strictObject({ name: bucketName, idempotency_key: requestKey })
);
const deleteBucketInput = cacheToolSchema(
	z.strictObject({ bucket: bucketName, confirm: z.boolean(), idempotency_key: requestKey })
);
const rotateKeyInput = cacheToolSchema(z.strictObject({ key_id: keyId }));
const revokeKeyInput = cacheToolSchema(
	z.strictObject({ key_id: keyId, confirm: z.boolean(), idempotency_key: requestKey })
);
const usageRangeInput = cacheToolSchema(paging.extend({ start_date: date, end_date: date }));
const bucketPage = page(bucket);
const keyPage = page(key);

const fail = (text: string): CallToolResult => ({
	content: [{ type: 'text', text }],
	isError: true
});
const notConfirmed = () => fail('Set confirm to true only after the user approves this action.');

const BILLING_NEXT_STEP: ReadonlyMap<string, string> = new Map([
	[
		'account_read_only',
		'If the reason is a payment, anyone who can manage billing, or a workspace Owner, can settle it in Billing at https://console.kofra.app/billing. For plans and billing steps, call docs_read with slug storage-plans.'
	]
]);

// Here only key_revoke can answer this code. The catalogue hint says to use a
// listed ID, which after a repeated revoke belongs to a key still in use. Kofra
// answers the same for a revoked key, a mistyped ID and another workspace's key.
const KEY_NOT_FOUND_HINT =
	'No active key has this ID. If this is the exact ID of a key in this workspace and you repeated a key_revoke that gave no clear result, the key is already revoked. If the ID is mistyped or the key is in another workspace, the key you meant may still be active. Confirm with keys_list and whoami. Do not revoke a different key unless the user approves it.';

// Kofra request IDs: "req_" and 26 lowercase Crockford base32 characters.
const REQUEST_ID = /^req_[0-9a-hjkmnp-tv-z]{26}$/;

function safeError(
	error: unknown,
	operation: 'read' | 'write',
	retryAfter?: number
): CallToolResult {
	let text = errorText(error, operation, retryAfter);
	if (error instanceof KofraError) {
		const retryable =
			errorsByCode.get(error.code)?.retryable ??
			(error.retryable === true && (error.status === 429 || error.status === 503));
		if (retryable && retryAfter !== undefined)
			text += ` Retry-After is ${retryAfter} ${retryAfter === 1 ? 'second' : 'seconds'}.`;
		if (REQUEST_ID.test(error.requestId)) text += ` Kofra request ID: ${error.requestId}.`;
	}
	return fail(text);
}

function errorText(error: unknown, operation: 'read' | 'write', retryAfter?: number): string {
	if (error instanceof KofraError) {
		const entry = errorsByCode.get(error.code);
		if (entry) {
			const hint = entry.code === 'key_not_found' ? KEY_NOT_FOUND_HINT : entry.hint;
			const text = `${entry.code}: ${entry.title}. ${hint}`;
			const billing = BILLING_NEXT_STEP.get(entry.code);
			return billing ? `${text} ${billing}` : text;
		}
		if (error.status === 401) return 'Kofra rejected this API token. Check that it is active.';
		if (error.status === 403)
			return 'Kofra refused this action. Check the token scope and workspace permissions.';
		if (operation === 'read') {
			if (error.retryable === false && (error.status === 429 || error.status === 503))
				return 'Kofra could not complete this read. Do not repeat the same request.';
			if (error.status === 429)
				return 'Kofra is limiting requests. Wait before retrying this read once.';
			if (error.status === 503 && error.retryable === true && retryAfter !== undefined)
				return 'Kofra is temporarily unavailable. Wait before retrying this read once.';
			if (error.status === 502 || error.status === 503 || error.status === 504)
				return 'Kofra is temporarily unavailable. Wait briefly, then retry this read once.';
		}
	}
	if (operation === 'read')
		return 'Kofra API did not complete this read. If the issue persists, contact Kofra support.';
	return 'Kofra API did not complete the request. Check the current state before retrying a write.';
}

function callOptions(signal: AbortSignal, idempotencyKey?: string) {
	return { signal: AbortSignal.any([signal, AbortSignal.timeout(API_TIMEOUT_MS)]), idempotencyKey };
}

export function registerManagementTools(
	server: McpServer,
	token: string,
	origin: string,
	transport: typeof fetch
): void {
	// The SDK forwards each call's signal but omits response headers from KofraError.
	const delays = new WeakMap<AbortSignal, number>();
	const fetch: typeof transport = async (input, init) => {
		const response = await transport(input, init);
		const value = response.headers.get('Retry-After');
		if (!response.ok && init?.signal && value && /^\d+$/.test(value)) {
			const seconds = Number(value);
			if (Number.isSafeInteger(seconds)) delays.set(init.signal, seconds);
		}
		return response;
	};
	const api = createKofraApi({ token, baseUrl: origin, fetch });
	const verifyToken = (options: CallOptions) =>
		api.call((sdk) => sdk.tokens.verify({}, options)).parse(tokenInfo);

	async function run(
		operation: 'read' | 'write',
		signal: AbortSignal,
		call: (options: CallOptions) => Promise<unknown>,
		idempotencyKey?: string
	): Promise<CallToolResult> {
		const options = callOptions(signal, idempotencyKey);
		try {
			const text = serializeExactJson(await call(options));
			if (text.includes(token)) return safeError(undefined, operation);
			return { content: [{ type: 'text', text }] };
		} catch (error) {
			return safeError(error, operation, delays.get(options.signal));
		}
	}

	async function keyHandoff(signal: AbortSignal, action: string): Promise<CallToolResult> {
		const options = callOptions(signal);
		try {
			const info = await verifyToken(options);
			if (!info.scopes.includes('keys:write'))
				return fail('insufficient_scope: This action requires keys:write.');
			return fail(action);
		} catch (error) {
			return safeError(error, 'read', delays.get(options.signal));
		}
	}

	registerTool(
		server,
		'buckets_list',
		{
			description: 'List a page of buckets visible to your token. Requires buckets:read.',
			inputSchema: pagingInput,
			annotations: READ
		},
		(args, { mcpReq }) =>
			run('read', mcpReq.signal, (options) =>
				api.call((sdk) => sdk.buckets.list(args, options)).parse(bucketPage)
			)
	);

	registerTool(
		server,
		'bucket_get',
		{
			description: 'Read one bucket and its stored bytes and object count. Requires buckets:read.',
			inputSchema: getBucketInput,
			annotations: READ
		},
		(args, { mcpReq }) =>
			run('read', mcpReq.signal, (options) =>
				api.call((sdk) => sdk.buckets.get(args, options)).parse(bucket)
			)
	);

	registerTool(
		server,
		'bucket_create',
		{
			description: 'Create an empty bucket with the given name. Requires buckets:write.',
			inputSchema: createBucketInput,
			annotations: CREATE
		},
		({ name, idempotency_key }, { mcpReq }) =>
			run(
				'write',
				mcpReq.signal,
				(options) =>
					api.call((sdk) => sdk.buckets.create({ body: { name } }, options)).parse(bucket),
				idempotency_key
			)
	);

	registerTool(
		server,
		'bucket_delete',
		{
			description:
				'Permanently delete an empty bucket and its access grants. Requires buckets:delete, explicit user approval and signed-in console confirmation.',
			inputSchema: deleteBucketInput,
			annotations: DELETE
		},
		({ bucket, confirm, idempotency_key }, { mcpReq }) => {
			if (!confirm) return notConfirmed();
			return run(
				'write',
				mcpReq.signal,
				async (options) => {
					await api.empty((sdk) => sdk.buckets.delete({ bucket }, options));
					return { deleted: true, bucket };
				},
				idempotency_key
			);
		}
	);

	registerTool(
		server,
		'keys_list',
		{
			description:
				'List a page of S3 access keys and their bucket permissions. Requires keys:read.',
			inputSchema: pagingInput,
			annotations: READ
		},
		(args, { mcpReq }) =>
			run('read', mcpReq.signal, (options) =>
				api.call((sdk) => sdk.keys.list(args, options)).parse(keyPage)
			)
	);

	registerTool(
		server,
		'key_create',
		{
			description:
				'Find the console page to create a scoped S3 access key and reveal its secret once. Requires keys:write.',
			inputSchema: createKeyInput,
			annotations: READ
		},
		(_args, { mcpReq }) =>
			keyHandoff(
				mcpReq.signal,
				'Create the S3 key with the requested bucket grants at https://console.kofra.app/keys/new. The console displays its secret once.'
			)
	);

	registerTool(
		server,
		'key_rotate',
		{
			description:
				'Find the console page to create a replacement S3 access key with the same grants. Requires keys:write.',
			inputSchema: rotateKeyInput,
			annotations: READ
		},
		(_args, { mcpReq }) =>
			keyHandoff(
				mcpReq.signal,
				'Use https://console.kofra.app/keys to look up the existing grants and create a replacement key. Revoke the old key after switching your clients.'
			)
	);

	registerTool(
		server,
		'key_revoke',
		{
			description:
				'Permanently revoke an S3 access key, including its presigned URLs. Requires keys:write and explicit user approval.',
			inputSchema: revokeKeyInput,
			annotations: DELETE
		},
		({ key_id, confirm, idempotency_key }, { mcpReq }) => {
			if (!confirm) return notConfirmed();
			return run(
				'write',
				mcpReq.signal,
				async (options) => {
					await api.empty((sdk) => sdk.keys.revoke({ key_id }, options));
					return { revoked: true, key_id };
				},
				idempotency_key
			);
		}
	);

	registerTool(
		server,
		'usage_current',
		{
			description:
				'Read current workspace storage, upload capacity and reset time, and download allowance. Requires usage:read.',
			inputSchema: emptyInput,
			annotations: READ
		},
		(_args, { mcpReq }) =>
			run('read', mcpReq.signal, (options) =>
				api.call((sdk) => sdk.usage.get({}, options)).parse(currentUsage)
			)
	);

	registerTool(
		server,
		'usage_get',
		{
			description:
				'Read daily peak stored bytes, egress (downloaded bytes) and uploads for an inclusive UTC date range. Requires usage:read.',
			inputSchema: usageRangeInput,
			annotations: READ
		},
		({ start_date, end_date, limit, cursor }, { mcpReq }) => {
			if (end_date < start_date) return fail('end_date must be on or after start_date.');
			const start = Date.parse(`${start_date}T00:00:00Z`);
			const after = new Date(start - UTC_DAY_MS).toISOString().slice(0, 10);
			const rangeDays = (Date.parse(`${end_date}T00:00:00Z`) - start) / UTC_DAY_MS + 1;
			// The API returns at most one row per day, in ascending order. A full
			// range-sized page has reached the end date even if some days are missing.
			const pageLimit = rangeDays < (limit ?? DEFAULT_USAGE_PAGE_SIZE) ? rangeDays : limit;
			return run('read', mcpReq.signal, async (options) => {
				const response = await api
					.call((sdk) => sdk.usage.days({ after, limit: pageLimit, cursor }, options))
					.parse(usagePage);
				return {
					data: response.data.filter(({ day }) => day >= start_date && day <= end_date),
					next_cursor: response.data.some(({ day }) => day >= end_date)
						? null
						: response.next_cursor
				};
			});
		}
	);

	registerTool(
		server,
		'whoami',
		{
			description:
				'Inspect the current token ID, workspace, effective scopes, bucket restrictions, IP restrictions, agent flag and expiry. Requires a valid token.',
			inputSchema: emptyInput,
			annotations: READ
		},
		(_args, { mcpReq }) => run('read', mcpReq.signal, (options) => verifyToken(options))
	);
}
