import './logs.js'; // before the server
import {createServer, type Env} from '../src/index.js';
import {describeAPI} from './api-suite.js';

describeAPI('the server package', async ({db, env, sender, getChainReader, verificationCache}) => {
	const app = createServer({
		getDB: () => db,
		getEnv: () => env as Env,
		getPushSender: () => sender,
		getChainReader,
		verificationCache,
	});
	return {request: async (path, init) => app.request(path, init)};
});
