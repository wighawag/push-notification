#!/usr/bin/env node
// Runs push.workerd.js in workerd, Cloudflare's runtime (the one wrangler installs), bundled
// by wrangler with the worker's own settings. `workerd test` opens no port. After `pnpm build`.
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const wrangler = require.resolve('wrangler');
const workerd = createRequire(wrangler)('workerd').default;
const setting = (name) => {
	const value = new RegExp(`^${name}\\s*=\\s*([^#\\n]+)`, 'm').exec(
		fs.readFileSync(path.join(root, 'wrangler.toml'), 'utf-8')
	)?.[1];
	if (!value) throw new Error(`wrangler.toml has no ${name}`);
	return value.trim();
};

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'push-notification-workerd-'));
try {
	execFileSync(
		process.execPath,
		[
			path.join(path.dirname(require.resolve('wrangler/package.json')), 'bin/wrangler.js'),
			...['deploy', 'test/push.workerd.js', '-e', 'production', '--dry-run', '--outdir', out],
		],
		{cwd: root, env: {...process.env, WRANGLER_SEND_METRICS: 'false'}, stdio: ['ignore', 'ignore', 'inherit']}
	);
	fs.writeFileSync(
		path.join(out, 'config.capnp'),
		`using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (services = [(name = "push", worker = (
	modules = [(name = "worker", esModule = embed "push.workerd.js")],
	compatibilityDate = ${setting('compatibility_date')},
	compatibilityFlags = ${setting('compatibility_flags')},
))]);
`
	);
	execFileSync(workerd, ['test', path.join(out, 'config.capnp')], {stdio: 'inherit'});
	console.log('the Web Push sender encrypts and signs in workerd');
} finally {
	fs.rmSync(out, {recursive: true, force: true});
}
