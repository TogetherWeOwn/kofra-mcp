export const REQUEST_ID_HEADER = 'Kofra-Request-Id';

const methods = new Set(['GET', 'HEAD', 'POST', 'DELETE', 'OPTIONS']);

export type RequestEvent = {
	requestId: string;
	method: string;
	route: string;
	status: number;
};

export async function withRequestTelemetry(
	request: Request,
	ctx: ExecutionContext,
	route: string,
	respond: () => Promise<Response>
): Promise<Response> {
	const requestId = crypto.randomUUID();
	const method = methods.has(request.method) ? request.method : 'OTHER';
	const span = ctx.tracing?.getActiveSpan();
	span?.updateName(`MCP ${route}`);
	span?.setAttributes({
		'kofra.request_id': requestId,
		'http.route': route,
		'http.request.method': method,
		'url.full': 'https://redacted.example.invalid/',
		'url.path': '/',
		'url.query': '',
		'server.address': '',
		'http.request.header.accept': '',
		'http.request.header.accept-encoding': '',
		'http.request.header.accept-language': '',
		'http.request.header.content-length': '',
		'http.request.header.content-type': '',
		'user_agent.original': '',
		'user_agent.os.name': '',
		'user_agent.os.version': '',
		'user_agent.browser.name': '',
		'user_agent.browser.major_version': '',
		'user_agent.browser.version': '',
		'user_agent.engine.name': '',
		'user_agent.engine.version': '',
		'user_agent.device.type': '',
		'user_agent.device.vendor': '',
		'user_agent.device.model': '',
		'cloudflare.asn': 0,
		'geo.timezone': '',
		'geo.continent.code': '',
		'geo.country.code': '',
		'geo.locality.name': '',
		'geo.locality.region': ''
	});
	const response = await respond();
	const record = ctx.exports?.RequestLog;
	if (record) {
		// RPC log metadata has no incoming URL. Keep logging failures off the request path.
		ctx.waitUntil(
			record.write({ requestId, method, route, status: response.status }).catch(() => {})
		);
	}
	const headers = new Headers(response.headers);
	headers.set(REQUEST_ID_HEADER, requestId);
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers
	});
}
