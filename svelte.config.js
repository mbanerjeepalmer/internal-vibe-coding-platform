/** @type {import('@sveltejs/kit').Config} */
const config = {
	kit: {
		csrf: {
			// SvelteKit checks form POSTs before they reach Better Auth. Keep this
			// exact Access callback origin alongside Better Auth's dynamic list.
			// Set CLOUDFLARE_ACCESS_ORIGIN at build time if the team domain changes.
			trustedOrigins: [
				process.env.CLOUDFLARE_ACCESS_ORIGIN ?? 'https://mbanerjeepalmer.cloudflareaccess.com'
			]
		}
	}
};

export default config;
