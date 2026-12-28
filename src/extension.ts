/**
 * omp-tokenplan-plugin extension entry.
 * Registers `tokenplan` through the OMP SDK, uses the shared device flow for
 * `/login tokenplan`, calls the Go API with Bearer auth, and exposes native
 * `omp usage` weekly/monthly percentages.
 */

import { fetchModels, PROVIDER, resolveBaseUrl, type ProviderModelShape } from "./model.ts";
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
import { resolveApiKey } from "./settings.ts";

interface ProviderRegistration {
	baseUrl: string;
	apiKey?: string;
	api: string;
	authHeader: boolean;
	models: ProviderModelShape[];
	fetchDynamicModels(apiKey?: string): Promise<ProviderModelShape[]>;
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
	setLabel(entryIdOrLabel: string, label?: string): void;
	registerProvider(name: string, config: ProviderRegistration): void;
}

export default async function tokenplanExtension(pi: PiLike): Promise<void> {
	pi.setLabel("Tokenplan Gateway");

	const apiKey = resolveApiKey();
	const baseUrl = resolveBaseUrl();
	const apiBaseUrl = resolveOmpApiBaseUrl();

	pi.registerProvider(PROVIDER, {
		baseUrl,
		api: "openai-completions",
		authHeader: true,
		...(apiKey ? { apiKey } : {}),
		models: [],
		async fetchDynamicModels(key?: string): Promise<ProviderModelShape[]> {
			if (!key) return [];
			return fetchModels(key, baseUrl);
		},
		oauth: {
			name: "Tokenplan",
			async login(callbacks: DeviceLoginCallbacks): Promise<string> {
				return loginWithDeviceFlow(apiBaseUrl, callbacks);
			},
			getApiKey: (credentials: string) => credentials,
		},
		usage: {
			id: PROVIDER,
			async fetchUsage({ credential }: { credential: UsageCredential }): Promise<UsageReport | null> {
				const key = usageCredentialKey(credential);
				if (!key) return null;
				return toUsageReport(await fetchUsage(apiBaseUrl, key));
			},
		},
	});
}
