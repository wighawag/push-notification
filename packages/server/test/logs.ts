// The server's error log, for a test to read. Imported before the server: named-logs gives a
// module that asked for its logger before a factory is hooked one that says nothing.
import {hook} from 'named-logs';

export const errorLog = {error: (..._messages: unknown[]) => {}};
const silent = () => {};

hook(
	() =>
		new Proxy({} as never, {
			get: (_, level) => (level === 'error' ? (...messages: unknown[]) => errorLog.error(...messages) : silent),
		}),
);
