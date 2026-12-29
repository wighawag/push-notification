// The CLI's logs: what the server reports as an error reaches stderr. No port, no network.
import fs from 'node:fs';
import path from 'node:path';
import {expect, it, vi} from 'vitest';
import '../src/logs.js';
import {createNodeServer} from '../src/index.js';

it('an error of the server is printed, other levels are not', async () => {
	const error = vi.spyOn(console, 'error').mockImplementation(() => {});
	const log = vi.spyOn(console, 'log').mockImplementation(() => {});
	const env = {VAPID_PUBLIC_KEY: 'unused', VAPID_PRIVATE_KEY: 'unused', PUSH_TOKENS: 'malformed'};
	const app = await createNodeServer({db: ':memory:', env});
	const body = JSON.stringify({
		address: '0x1',
		domain: 'game.example',
		message: {web_push: 8030, notification: {title: 't', navigate: '/'}},
	});
	const headers = {'content-type': 'application/json', authorization: 'Bearer x'};
	const response = await app.request('/api/push', {method: 'POST', headers, body});
	expect(response.status).toBe(500);
	expect(error).toHaveBeenCalledWith('push-notification-server:', expect.any(Error));

	const {logs} = await import('named-logs');
	logs('other').info('hidden');
	expect(error).toHaveBeenCalledTimes(1);
	expect(log).not.toHaveBeenCalled();
	logs('other').warn('shown');
	expect(error).toHaveBeenLastCalledWith('other:', 'shown');
	vi.restoreAllMocks();
});

it('the CLI hooks them before it imports the server', () => {
	const cli = fs.readFileSync(path.join(import.meta.dirname, '../src/cli.ts'), 'utf-8');
	expect(/^import .*$/m.exec(cli)![0]).toContain("'./logs.js'");
});
