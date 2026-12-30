#!/usr/bin/env node
import './logs.js'; // before the server
import {parseArgs} from 'node:util';
import {serve} from '@hono/node-server';
import type {Env} from '@push-notification/server';
import {loadCliEnv} from './env.js';
import {createNodeServer} from './index.js';

try {
	loadCliEnv();
} catch (err) {
	// an env file ldenv refuses: its message names the file and the line
	console.error(`push-notification-server: ${(err as Error).message}`);
	process.exit(1);
}

const {values} = parseArgs({options: {port: {type: 'string', short: 'p'}}});
const env = process.env as Env & {DB?: string; PORT?: string};
const port = parseInt(values.port ?? env.PORT ?? '34005');

const app = await createNodeServer({db: env.DB || 'file:push-notifications.db', env});
const server = serve({fetch: app.fetch, port}, (info) => {
	console.log(`push-notification-server on http://localhost:${info.port}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
	process.on(signal, () => server.close(() => process.exit(0)));
}
