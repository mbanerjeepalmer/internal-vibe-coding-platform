import tailwindcss from '@tailwindcss/vite';
import adapter from '@sveltejs/adapter-cloudflare';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({
	plugins: [
		tailwindcss(),
		sveltekit({
			csrf: {
				// SvelteKit checks form POSTs before they reach Better Auth. Keep this
				// exact Access callback origin alongside Better Auth's dynamic list.
				// Set CLOUDFLARE_ACCESS_ORIGIN at build time if the team domain changes.
				trustedOrigins: [
					process.env.CLOUDFLARE_ACCESS_ORIGIN ?? 'https://mbanerjeepalmer.cloudflareaccess.com'
				]
			},
			compilerOptions: {
				// Force runes mode for the project, except for libraries. Can be removed in svelte 6.
				runes: ({ filename }) => filename.split(/[/\\]/).includes('node_modules') ? undefined : true
			},

			adapter: adapter()
		})
	]
});
