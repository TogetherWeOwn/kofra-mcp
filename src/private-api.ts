import { boundedApiResponse } from './management';

// Cloudflare instruments fetch URLs in the caller's trace. The Dynamic Worker
// has no retained telemetry or tail and receives the real URL over RPC.
const source = `
import { RpcTarget, WorkerEntrypoint } from 'cloudflare:workers';

class ApiCall extends RpcTarget {
	#controller = new AbortController();
	#origin;

	constructor(origin) {
		super();
		this.#origin = origin;
	}

	abort() {
		this.#controller.abort();
	}

	async send(request) {
		try {
			const url = new URL(request.url);
			if (url.origin === this.#origin && !url.username && !url.password) {
				return await fetch(request, {
					cache: 'no-store', redirect: 'manual', signal: this.#controller.signal
				});
			}
		} catch {
			// Network errors can include the private URL.
		}
		throw new Error('Workspace API unavailable');
	}
}

export default class extends WorkerEntrypoint {
	open() { return new ApiCall(this.env.API_ORIGIN); }
}
`;

interface ApiCall extends Disposable {
	abort(): Promise<void>;
	send(request: Request): Promise<Response>;
}

async function openCall(entry: { open(): Promise<ApiCall> }, signal?: AbortSignal | null) {
	if (!signal) return entry.open();
	signal.throwIfAborted();
	const cancelled = Promise.withResolvers<never>();
	const abort = () => cancelled.reject(signal.reason);
	signal.addEventListener('abort', abort, { once: true });
	try {
		const opening = entry.open().then((call) => {
			// An RPC stub arriving after cancellation still belongs to this caller.
			if (signal.aborted) {
				call[Symbol.dispose]();
				signal.throwIfAborted();
			}
			return call;
		});
		return await Promise.race([opening, cancelled.promise]);
	} finally {
		signal.removeEventListener('abort', abort);
	}
}

export function privateApi(loader: WorkerLoader, version: string, origin: string): typeof fetch {
	return async (input, init) => {
		const signal = init?.signal;
		signal?.throwIfAborted();
		const worker = loader.get(`mcp-api:${version}:${origin}`, () => ({
			compatibilityDate: '2026-11-19',
			mainModule: 'api.js',
			modules: { 'api.js': source },
			env: { API_ORIGIN: origin }
		}));
		const entry = worker.getEntrypoint() as unknown as { open(): Promise<ApiCall> };
		using call = await openCall(entry, signal);
		signal?.throwIfAborted();
		const abort = () => void call.abort().catch(() => {});
		signal?.addEventListener('abort', abort, { once: true });
		try {
			const request = new Request(input, { ...init, signal: null });
			return await boundedApiResponse(await call.send(request));
		} finally {
			signal?.removeEventListener('abort', abort);
		}
	};
}
