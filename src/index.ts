import { WorkerEntrypoint } from 'cloudflare:workers';
import { handler } from './app';
import type { RequestEvent } from './observability';

// Cloudflare adds ingress URL metadata to HTTP invocation logs. This private
// loopback entrypoint records requests with RPC metadata and fixed fields.
export class RequestLog extends WorkerEntrypoint {
	write(event: RequestEvent): void {
		console.log({ event: 'mcp_request', ...event });
	}
}

export default handler;
