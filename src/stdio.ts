import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { parseToken } from './management';
import { createServer } from './server';

const token = parseToken(process.env.KOFRA_API_TOKEN);
serveStdio(() => createServer(token));
