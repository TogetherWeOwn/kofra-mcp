import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { API_ORIGIN, boundedApiResponse, parseToken } from './management';
import { createServer } from './server';

const token = parseToken(process.env.KOFRA_API_TOKEN);
const transport: typeof fetch = async (input, init) =>
	boundedApiResponse(await fetch(input, { ...init, cache: 'no-store' }), init?.method);
serveStdio(() => createServer(token ? { token, origin: API_ORIGIN, transport } : undefined));
