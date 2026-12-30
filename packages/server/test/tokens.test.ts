import {describe, expect, it} from 'vitest';
import {authorizeDomain, parseTokens} from '../src/auth/tokens.js';
import {sha256Hex} from './harness.js';

describe('PUSH_TOKENS: a token per domain, naming its sender or not', () => {
	it('reads <domain>:<sha256> as a token naming no sender, and <sender>@<domain>:<sha256> as naming one', async () => {
		const hash = await sha256Hex('t');
		const entries = parseTokens(
			`game.example:${hash}, missiv@game.example:${hash} triggers@localhost:5173:${hash},triggers-2@http://192.168.1.10:5173:${hash}`,
		);
		expect(entries.map(({domain, sender}) => ({domain, sender}))).toEqual([
			{domain: 'https://game.example', sender: undefined},
			{domain: 'https://game.example', sender: 'missiv'},
			{domain: 'http://localhost:5173', sender: 'triggers'},
			{domain: 'http://192.168.1.10:5173', sender: 'triggers-2'},
		]);
	});

	it('throws on a malformed sender or an entry without a domain, naming it', async () => {
		const hash = await sha256Hex('t');
		expect(() => parseTokens(`Missiv@game.example:${hash}`)).toThrow('"Missiv"');
		expect(() => parseTokens(`2fa@game.example:${hash}`)).toThrow('"2fa"');
		expect(() => parseTokens(`missiv@:${hash}`)).toThrow('PUSH_TOKENS');
		// a token set in place of its hash is not repeated
		expect(() => parseTokens(`game.example:${hash}, the-token-itself`)).toThrow(/entry 2 is not$/);
	});

	it("answers the token's sender for its domain, and no sender for a token naming none", async () => {
		const config = `missiv@game.example:${await sha256Hex('m')}, game.example:${await sha256Hex('old')}`;
		expect(await authorizeDomain(config, 'm', 'game.example')).toEqual({result: 'authorized', sender: 'missiv'});
		expect(await authorizeDomain(config, 'old', 'game.example')).toEqual({result: 'authorized', sender: undefined});
		expect(await authorizeDomain(config, 'm', 'other.example')).toEqual({result: 'forbidden'});
		expect(await authorizeDomain(config, 'guess', 'game.example')).toEqual({result: 'unauthenticated'});
		expect(await authorizeDomain(config, undefined, 'game.example')).toEqual({result: 'unauthenticated'});
	});
});
