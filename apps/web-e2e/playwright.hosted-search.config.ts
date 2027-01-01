import { defineConfig } from '@playwright/test';
import path from 'node:path';
import { directoryOrigin, directoryPort, hostedProject, serviceOrigin } from './helpers/hosted-agent-search';

// This project needs no authenticated state. Both services run only on loopback.
export default defineConfig({
	testDir: './tests/api',
	testMatch: '**/agent-access.spec.ts',
	grep: /hosted search follows the approved release/,
	projects: [{ name: hostedProject }],
	workers: 1,
	retries: 0,
	timeout: 120_000,
	use: { baseURL: directoryOrigin },
	webServer: {
		command: `node node_modules/next/dist/bin/next dev --webpack --hostname 127.0.0.1 --port ${directoryPort}`,
		cwd: path.resolve(__dirname, '../web'),
		port: directoryPort,
		reuseExistingServer: false,
		env: {
			NEXT_TELEMETRY_DISABLED: '1',
			WORK_SI_DIRECTORY_ORIGIN: directoryOrigin,
			WORK_SI_SERVICE_ORIGIN: serviceOrigin
		}
	}
});
