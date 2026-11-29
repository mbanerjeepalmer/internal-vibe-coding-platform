import tailwindcss from '@tailwindcss/vite';
import adapter from '@sveltejs/adapter-cloudflare';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({
	// Deliberately absent from normal builds. This requires a separate build
	// and explicit runtime opt-in; never set it for a deployable artifact.
	define: { __VIBE_LOCAL_SANDBOX_BUILD__: JSON.stringify(process.env.VIBE_LOCAL_SANDBOX_BUILD === '1') },
	plugins: [
		tailwindcss(),
		sveltekit({
			compilerOptions: {
				// Force runes mode for the project, except for libraries. Can be removed in svelte 6.
				runes: ({ filename }) => filename.split(/[/\\]/).includes('node_modules') ? undefined : true
			},

			adapter: adapter()
		})
	]
});
