import { getEventListeners } from 'node:events';
import { expect, it, vi } from 'vitest';
import { privateApi } from '../src/private-api';

const origin = 'https://api.kofra.app';

it('honors cancellation during loader startup and disposes a late target', async () => {
	const target = { abort: vi.fn(), send: vi.fn(), [Symbol.dispose]: vi.fn() };
	const opening = Promise.withResolvers<typeof target>();
	const loader = { get: () => ({ getEntrypoint: () => ({ open: () => opening.promise }) }) };
	const transport = privateApi(loader as unknown as WorkerLoader, 'test', origin);
	const controller = new AbortController();
	const pending = transport(origin, { signal: controller.signal });
	controller.abort();
	await expect(pending).rejects.toBe(controller.signal.reason);
	opening.resolve(target);
	await opening.promise;
	expect(target[Symbol.dispose]).toHaveBeenCalledOnce();
	expect(target.send).not.toHaveBeenCalled();
});

it('forwards cancellation to an in-flight call and removes its listeners', async () => {
	const started = Promise.withResolvers<void>();
	const result = Promise.withResolvers<Response>();
	const target = {
		abort: vi.fn(async () => result.reject(new Error('Workspace API unavailable'))),
		send: () => {
			started.resolve();
			return result.promise;
		},
		[Symbol.dispose]: vi.fn()
	};
	const loader = { get: () => ({ getEntrypoint: () => ({ open: async () => target }) }) };
	const transport = privateApi(loader as unknown as WorkerLoader, 'test', origin);
	const controller = new AbortController();
	const pending = transport(origin, { signal: controller.signal });
	await started.promise;
	controller.abort();
	await expect(pending).rejects.toThrow('Workspace API unavailable');
	expect(target.abort).toHaveBeenCalledOnce();
	expect(target[Symbol.dispose]).toHaveBeenCalledOnce();
});

it('leaves no abort listener on the caller signal after a call completes', async () => {
	const target = {
		abort: vi.fn(),
		send: async () => new Response('ok'),
		[Symbol.dispose]: vi.fn()
	};
	const loader = { get: () => ({ getEntrypoint: () => ({ open: async () => target }) }) };
	const transport = privateApi(loader as unknown as WorkerLoader, 'test', origin);
	const controller = new AbortController();
	await (await transport(origin, { signal: controller.signal })).text();
	expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
});

function replying(response: Response) {
	const target = { abort: vi.fn(), send: async () => response, [Symbol.dispose]: vi.fn() };
	const loader = { get: () => ({ getEntrypoint: () => ({ open: async () => target }) }) };
	return privateApi(loader as unknown as WorkerLoader, 'test', origin);
}

it('reads at most 2 MiB of an upstream response, error responses included', async () => {
	const limit = 2 * 1024 * 1024;
	const full = await replying(new Response(new Uint8Array(limit)))(origin);
	expect((await full.arrayBuffer()).byteLength).toBe(limit);
	for (const status of [200, 500])
		await expect(
			replying(new Response(new Uint8Array(limit + 1), { status }))(origin),
			String(status)
		).rejects.toThrow('exceeds the size limit');
});

it('sends calls only to the API origin, without following redirects', async () => {
	const runtime = `data:text/javascript,${encodeURIComponent(
		'export class RpcTarget { [Symbol.dispose]() {} } export class WorkerEntrypoint { constructor(ctx, env) { this.env = env; } }'
	)}`;
	const loader = {
		get: (_name: string, load: () => { modules: Record<string, string>; env: unknown }) => ({
			getEntrypoint: () => ({
				open: async () => {
					const { modules, env } = load();
					const source = modules['api.js']?.replace("'cloudflare:workers'", `'${runtime}'`) ?? '';
					const worker = await import(`data:text/javascript,${encodeURIComponent(source)}`);
					return new worker.default({}, env).open();
				}
			})
		})
	};
	const sent: Request[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: Request, init: RequestInit) => {
			sent.push(new Request(input, init));
			return new Response('ok');
		})
	);
	try {
		const transport = privateApi(loader as unknown as WorkerLoader, 'test', origin);
		expect(await (await transport(`${origin}/v1/buckets`)).text()).toBe('ok');
		for (const url of ['http://api.kofra.app/v1/buckets', 'https://api.kofra.app.example.com/'])
			await expect(transport(url), url).rejects.toThrow('Workspace API unavailable');
		expect(sent.map((r) => [r.url, r.redirect])).toEqual([[`${origin}/v1/buckets`, 'manual']]);
	} finally {
		vi.unstubAllGlobals();
	}
});
