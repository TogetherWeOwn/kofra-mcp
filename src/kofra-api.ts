import { z } from 'zod';
import { Core, KofraError, type CallOptions } from '../content/sdk/core.ts';
import { resources, type Plan } from '../content/sdk/operations.ts';

export { KofraError, type CallOptions };

const MAX_INT64 = 9_223_372_036_854_775_807n;
const INVALID_INTEGER = Symbol('invalid-integer');
declare const COUNT_BRAND: unique symbol;
declare const CALL_BRAND: unique symbol;

export const count = z.int64().nonnegative().brand<typeof COUNT_BRAND>();
type ExactCount = z.output<typeof count>;

type Sdk = ReturnType<typeof resources>;

type PendingCall<Reply> = { readonly [CALL_BRAND]: Reply };

type CallResource<Resource> = {
	[Method in keyof Resource]: Resource[Method] extends (...args: infer Args) => Promise<infer Reply>
		? (...args: Args) => PendingCall<Reply>
		: never;
};

type CallSdk = { [Name in keyof Sdk]: CallResource<Sdk[Name]> };

type Exact<T> = T extends number
	? ExactCount
	: T extends readonly (infer Item)[]
		? Exact<Item>[]
		: T extends object
			? { [K in keyof T]: Exact<T[K]> }
			: T;

type ShapeValue<T> = T extends ExactCount
	? 'count'
	: T extends readonly (infer Item)[]
		? readonly Shape<Item>[]
		: T extends object
			? { [K in keyof T]: Shape<T[K]> }
			: T extends bigint
				? 'bigint'
				: T extends number
					? 'number'
					: T extends string
						? 'string'
						: T extends boolean
							? 'boolean'
							: T extends undefined
								? 'undefined'
								: T extends null
									? 'null'
									: 'other';

type Shape<T> = 0 extends 1 & T ? 'any' : ShapeValue<T>;

type SameShape<A, B> = [Shape<A>] extends [Shape<B>]
	? [Shape<B>] extends [Shape<A>]
		? true
		: false
	: false;

type Matching<Output extends z.ZodType, Expected> =
	SameShape<z.output<Output>, Expected> extends true
		? unknown
		: {
				'Output schema differs from the exact Kofra API response (use count from ./kofra-api for numeric fields)': Shape<Expected>;
			};

const pendingCalls = new WeakMap<object, (sdk: Sdk) => Promise<unknown>>();

const callSdk = new Proxy({} as CallSdk, {
	get(_target, resource) {
		if (typeof resource !== 'string' || resource === 'then') return undefined;
		return new Proxy(
			{},
			{
				get(_resourceTarget, method) {
					if (typeof method !== 'string' || method === 'then') return undefined;
					return (...args: unknown[]) => {
						const pending = {} as PendingCall<unknown>;
						pendingCalls.set(pending, (sdk) => {
							const group = Reflect.get(sdk, resource);
							const fn =
								typeof group === 'object' && group !== null
									? Reflect.get(group, method)
									: undefined;
							if (typeof fn !== 'function')
								throw new Error(`Unknown Kofra API call: ${resource}.${method}`);
							return Reflect.apply(fn, group, args);
						});
						return pending;
					};
				}
			}
		);
	}
});

function runPending<Reply>(select: (sdk: CallSdk) => PendingCall<Reply>, sdk: Sdk) {
	const pending = select(callSdk);
	const execute = pendingCalls.get(pending);
	if (!execute) throw new Error('Expected a Kofra SDK call');
	return execute(sdk);
}

// JSON.parse has already checked the token's syntax. Shift the decimal point
// on the source digits so neither rounding nor underflow can hide a fraction.
function exactInteger(source: string): bigint | undefined {
	const [mantissa = '', exponent = '0'] = source.split(/[eE]/);
	const [whole = '', fraction = ''] = mantissa.split('.');
	const digits = whole + fraction;
	const first = digits.search(/[1-9]/);
	if (first === -1) return 0n;
	if (digits.startsWith('-')) return undefined;

	const end = whole.length + Number(exponent);
	const width = end - first;
	if (width < 1 || width > 19 || /[1-9]/.test(digits.slice(end))) return undefined;
	const value = BigInt(digits.slice(first, end).padEnd(width, '0'));
	return value <= MAX_INT64 ? value : undefined;
}

function reviveInteger(_field: string, value: unknown, context?: { source?: string }) {
	if (typeof value !== 'number') return value;
	return (context?.source ? exactInteger(context.source) : undefined) ?? INVALID_INTEGER;
}

function serializeInteger(_field: string, value: unknown) {
	if (typeof value !== 'bigint') return value;
	return (JSON as JSON & { rawJSON(value: string): unknown }).rawJSON(value.toString());
}

export function serializeExactJson(value: unknown): string {
	return JSON.stringify(value, serializeInteger);
}

export function createKofraApi(config: { token: string; baseUrl: string; fetch: typeof fetch }) {
	const clientConfig = { ...config, maxRetries: 0 };
	const emptySdk = resources(new Core(clientConfig));

	// The SDK parses JSON numbers as JavaScript numbers, which round above 2^53 - 1.
	// Intercept ok responses and parse their text once with reviveInteger instead.
	function call<Reply>(select: (sdk: CallSdk) => PendingCall<Reply>) {
		return {
			async parse<Output extends z.ZodType>(
				output: Output & Matching<Output, Exact<Reply>>
			): Promise<z.output<Output>> {
				let original: Response | undefined;
				const core = new Core({
					...clientConfig,
					async fetch(input, init) {
						const response = await config.fetch(input, init);
						if (!response.ok) return response;
						if (original) throw new Error('Expected one API response');
						original = response;
						return new Response(null, { status: response.status, headers: response.headers });
					}
				});
				await runPending(select, resources(core));
				if (!original) throw new Error('Missing API response');
				return z.parse<Output>(output, JSON.parse(await original.text(), reviveInteger));
			}
		};
	}

	async function empty(select: (sdk: CallSdk) => PendingCall<undefined | Plan>): Promise<void> {
		const result = await runPending(select, emptySdk);
		if (result !== undefined) throw new Error('Expected an empty API response');
	}

	return { call, empty };
}
