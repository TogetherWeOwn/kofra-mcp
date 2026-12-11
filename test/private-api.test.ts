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
