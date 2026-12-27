import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
	testDir: 'tests',
	fullyParallel: true,
	forbidOnly: !!process.env.CI,
	retries: process.env.CI ? 2 : 0,
	reporter: 'list',
	use: {
		baseURL: 'http://localhost:4173',
		trace: 'on-first-retry',
		launchOptions: {
			args: ['--no-sandbox']
		}
	},
	projects: [
		{ name: 'setup', testMatch: /.*\.setup\.ts/ },
		{
			name: 'chromium',
			use: { ...devices['Desktop Chrome'], storageState: 'playwright/.auth/dev-chef.json' },
			dependencies: ['setup']
		}
	],
	webServer: {
		// The production preview intentionally rejects the local sandbox
		// provider. Browser tests use Vite's development runtime and the same
		// local-only environment file as the dev-session fixture.
		command: 'SANDBOX_PROVIDER=local node --env-file=.dev.vars node_modules/vite/bin/vite.js dev --port 4173',
		url: 'http://localhost:4173',
		reuseExistingServer: !process.env.CI
	}
});
