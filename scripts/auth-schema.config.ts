import { betterAuth } from 'better-auth';
import { DatabaseSync } from 'node:sqlite';
import { oauthProviderPlugins } from '../src/lib/server/oauth-provider.ts';

// Used only by `npx auth generate` to emit the OAuth/JWKS D1 schema. No real
// credentials or database connection are used by this configuration.
export const auth = betterAuth({
	baseURL: 'https://vibe.kitchen',
	secret: 'schema-generation-only-not-a-secret',
	database: new DatabaseSync(':memory:'),
	disabledPaths: ['/token'],
	session: { storeSessionInDatabase: true },
	plugins: oauthProviderPlugins()
});
