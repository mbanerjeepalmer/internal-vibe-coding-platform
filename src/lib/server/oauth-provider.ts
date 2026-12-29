import { jwt } from 'better-auth/plugins';
import { oauthProvider } from '@better-auth/oauth-provider';

async function isExecutiveChef(db: D1Database | undefined, userId: string) {
	if (!db) return false;
	const row = await db
		.prepare('SELECT 1 AS allowed FROM platform_admins WHERE user_id = ?')
		.bind(userId)
		.first<{ allowed: number }>();
	return Boolean(row);
}

/** Better Auth OIDC provider settings shared by the app and schema generator. */
export function oauthProviderPlugins(db?: D1Database) {
	return [
		jwt({
			disableSettingJwtHeader: true,
			jwks: { keyPairConfig: { alg: 'RS256' } }
		}),
		oauthProvider({
			loginPage: '/signin',
			consentPage: '/consent',
			requireOpenId: true,
			scopes: ['openid', 'profile', 'email'],
			// Cloudflare Access reads identity claims from the ID token. Better
			// Auth otherwise limits profile/email claims to UserInfo in this flow.
			customIdTokenClaims: ({ user, scopes }) => ({
				...(scopes.includes('profile') ? { name: user.name } : {}),
				...(scopes.includes('email')
					? { email: user.email, email_verified: Boolean(user.emailVerified) }
					: {})
			}),
			// The plugin otherwise permits every signed-in user to register clients
			// and resources. Client administration is platform-owner only.
			clientPrivileges: ({ user }) => (user ? isExecutiveChef(db, user.id) : false),
			resourcePrivileges: ({ user }) => (user ? isExecutiveChef(db, user.id) : false)
		})
	];
}
