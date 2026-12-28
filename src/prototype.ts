/**
 * Minimal OMP SDK prototype: registers the Tokenplan provider through the
 * same structural surface OMP exposes, proves device login against the Go API,
 * and maps account-wide usage to `omp usage`.
 */

import { fetchModels, resolveBaseUrl, type ProviderModelShape } from "./model.ts";
import {
	fetchUsage,
	loginWithDeviceFlow,
	resolveOmpApiBaseUrl,
	toUsageReport,
	usageCredentialKey,
	type DeviceLoginCallbacks,
	type UsageCredential,
	type UsageReport,
} from "./omp-api.ts";

interface ProviderRegistration {
	baseUrl: string;
	api: string;
	authHeader: boolean;
	models: ProviderModelShape[];
	fetchDynamicModels(key?: string): Promise<ProviderModelShape[]>;
	oauth: {
		name: string;
		login(callbacks: DeviceLoginCallbacks): Promise<string>;
		getApiKey(credentials: string): string;
	};
	usage: {
		id: string;
		fetchUsage(params: { credential: UsageCredential }): Promise<UsageReport | null>;
	};
}

interface PiLike {
	setLabel?(label: string): void;
	registerProvider(name: string, config: ProviderRegistration): void;
}

export interface PrototypeOptions {
	apiBaseUrl?: string;
	gatewayBaseUrl?: string;
}

export async function registerPrototype(pi: PiLike, options: PrototypeOptions = {}): Promise<void> {
	const apiBase = (options.apiBaseUrl ?? resolveOmpApiBaseUrl()).replace(/\/+$/, "");
	const gatewayBase = (options.gatewayBaseUrl ?? resolveBaseUrl()).replace(/\/+$/, "");

	pi.setLabel?.("Tokenplan OMP prototype");
	pi.registerProvider("tokenplan", {
		baseUrl: gatewayBase,
		api: "openai-completions",
		authHeader: true,
		models: [],
		async fetchDynamicModels(key?: string): Promise<ProviderModelShape[]> {
			if (!key) return [];
			return fetchModels(key, gatewayBase);
		},
		oauth: {
			name: "Tokenplan",
			async login(callbacks: DeviceLoginCallbacks): Promise<string> {
				return loginWithDeviceFlow(apiBase, callbacks);
			},
			getApiKey: (credentials: string) => credentials,
		},
		usage: {
			id: "tokenplan",
			async fetchUsage({ credential }: { credential: UsageCredential }): Promise<UsageReport | null> {
				const key = usageCredentialKey(credential);
				if (!key) return null;
				return toUsageReport(await fetchUsage(apiBase, key));
			},
		},
	});
}
