/**
 * omp-tokenplan-plugin extension entry.
 * Registers `tokenplan` through the OMP SDK, uses the shared device flow for
 * `/login tokenplan`, calls the Go API with Bearer auth, and exposes native
 * `omp usage` weekly/monthly percentages.
 */

import { isDeepStrictEqual } from "node:util";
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

type HostModel = ProviderModelShape & { provider: string };

interface SessionContext {
	model?: HostModel;
	modelRegistry: {
		awaitBackgroundRefresh(): Promise<void>;
		refreshDiscoverableProviders(providers: string[], strategy: "online"): Promise<void>;
		find(provider: string, id: string): HostModel | undefined;
	};
	sessionManager: { getBranch(): { type: string }[] };
}

interface PiLike {
	setLabel(entryIdOrLabel: string, label?: string): void;
	registerProvider(name: string, config: ProviderRegistration): void;
	on(event: "session_start", handler: (event: unknown, ctx: SessionContext) => Promise<void>): void;
	setModel(model: HostModel): Promise<boolean>;
	getThinkingLevel(): string | undefined;
	setThinkingLevel(level: string): void;
}

// A CLI selection can legitimately equal the *old* default. OMP's session
// event contains only the resolved value, so do not replace an explicit flag.
function hasThinkingOption(model: HostModel): boolean {
	return process.argv.some((arg, index) =>
		arg === "--thinking" || arg.startsWith("--thinking=") ||
		((process.argv[index - 1] === "--model" || arg.startsWith("--model=")) &&
			arg.includes(`${model.id}:`)),
	);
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

	// OMP hydrates its cached provider list before resolving the session model.
	// Refresh only this provider and rebind an already selected Tokenplan model.
	pi.on("session_start", async (_event, ctx) => {
		await ctx.modelRegistry.awaitBackgroundRefresh();
		await ctx.modelRegistry.refreshDiscoverableProviders([PROVIDER], "online");
		const selected = ctx.model;
		if (!selected || selected.provider !== PROVIDER) return;
		const current = ctx.modelRegistry.find(PROVIDER, selected.id);
		if (!current || current.id !== selected.id || current.provider !== PROVIDER || isDeepStrictEqual(selected, current)) return;
		const previous = pi.getThinkingLevel();
		const fresh = !hasThinkingOption(selected) && !ctx.sessionManager.getBranch().some((entry) => entry.type === "message");
		if (!(await pi.setModel(current))) return;
		const initial = current.thinking?.defaultLevel;
		if (initial && fresh && previous === selected.thinking?.defaultLevel && pi.getThinkingLevel() !== initial) {
			pi.setThinkingLevel(initial);
		}
	});
}
