// The server's errors and warnings on stderr, for the CLI. Imported before the server: named-logs
// gives a module that asked for its logger before a factory is hooked one that says nothing.
import {hook} from 'named-logs';

const silent = () => {};

hook(
	(namespace) =>
		new Proxy({} as never, {
			get: (_, level) =>
				level === 'error' || level === 'warn'
					? (...messages: unknown[]) => console.error(`${namespace}:`, ...messages)
					: silent,
		}),
);
