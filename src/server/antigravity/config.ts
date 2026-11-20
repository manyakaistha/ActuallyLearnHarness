import { antigravityCatalog, configureAntigravitySource } from "../../agent/antigravity/runtime-source.ts";
import { settingsStore } from "../../store/settings.ts";
import { antigravityAccounts } from "./account.ts";
import { currentRuntime } from "./installation.ts";

export function antigravityEnabled(): boolean {
	return settingsStore.readSettings()?.antigravity?.enabled === true;
}

export function antigravityAvailable(): boolean {
	return antigravityEnabled()
		&& currentRuntime() !== null
		&& antigravityAccounts.activeAccountSignedIn()
		&& antigravityCatalog().models.length > 0;
}

let configured = false;

export function ensureAntigravityConfigured(): void {
	if (configured) return;
	configureAntigravitySource({
		launchSpec() {
			const launch = antigravityAccounts.resolveLaunch(antigravityEnabled());
			return launch.ok ? launch.info.spec : null;
		},
		resolveLaunch() {
			return antigravityAccounts.resolveLaunch(antigravityEnabled());
		},
		onSignedOut: (accountId) => antigravityAccounts.markAccountSignedOut(accountId),
		onQuotaError: (input) => antigravityAccounts.handleQuotaFailover(input),
	});
	antigravityAccounts.initialize();
	antigravityAccounts.syncActiveCatalog();
	configured = true;
}

ensureAntigravityConfigured();
