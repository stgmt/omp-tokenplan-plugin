/**
 * omp-tokenplan-plugin extension entry.
 * Registers `tokenplan` through the OMP SDK, uses the shared device flow for
 * `/login tokenplan`, calls the Go API with Bearer auth, and exposes native
 * `omp usage` weekly/monthly percentages.
 */

import { isDeepStrictEqual } from "node:util";
import { engines } from "../package.json";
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
	agent: { kind: "main" | "sub" };
	modelRegistry: {
		awaitBackgroundRefresh(): Promise<void>;
		refreshDiscoverableProviders(providers: string[], strategy: "online"): Promise<void>;
		find(provider: string, id: string): HostModel | undefined;
	};
	sessionManager: { getBranch(): { type: string }[] };
}

interface PiLike {
	pi: {
		VERSION: string;
		ModelRegistry: { prototype: SessionContext["modelRegistry"] };
		SessionManager: { prototype: SessionContext["sessionManager"] };
	};
	setLabel(entryIdOrLabel: string, label?: string): void;
	registerProvider(name: string, config: ProviderRegistration): void;
	on(event: "session_start", handler: (event: unknown, ctx: SessionContext) => Promise<void>): void;
	setModel(model: HostModel): Promise<boolean>;
	getThinkingLevel(): string | undefined;
	setThinkingLevel(level: string): void;
}

// OMP is a Bun application. Check the same version range as the installer
// and the SDK injected by the running binary, including on manual installs.
declare const Bun: { semver: { satisfies(version: string, range: string): boolean } };

function checkHost(api: PiLike): void {
	const sdk = api.pi;
	const registry = sdk?.ModelRegistry?.prototype;
	const required = [
		api.setLabel, api.registerProvider, api.on, api.getThinkingLevel, api.setThinkingLevel, api.setModel,
		registry?.awaitBackgroundRefresh, registry?.refreshDiscoverableProviders, registry?.find,
		sdk?.SessionManager?.prototype?.getBranch,
	];
	if (!sdk?.VERSION || !Bun.semver.satisfies(sdk.VERSION, engines.omp) || required.some((fn) => typeof fn !== "function")) {
		throw new Error(`Tokenplan requires OMP ${engines.omp} with provider-scoped model refresh. Please update OMP.`);
	}
}

// OMP resolves launch options against the cached model before session_start.
// Retain the requested value, which may have just become available.
function launchThinking(model: HostModel): string | undefined {
	let suffix: string | undefined;
	for (let i = 2; i < process.argv.length; i++) {
		const arg = process.argv[i]!;
		if (arg === "--") break;
		if (arg === "--thinking") return process.argv[i + 1];
		if (arg.startsWith("--thinking=")) return arg.slice("--thinking=".length);
		const selector = arg === "--model" ? process.argv[i + 1] : arg.startsWith("--model=") ? arg.slice(8) : undefined;
		if (selector?.startsWith(`${PROVIDER}/${model.id}:`) || selector?.startsWith(`${model.id}:`)) {
			suffix = selector.split(":").at(-1);
		}
	}
	return suffix;
}

export default async function tokenplanExtension(pi: PiLike): Promise<void> {
	checkHost(pi);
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
		const explicit = ctx.agent.kind === "main" ? launchThinking(selected) : undefined;
		if (!(await pi.setModel(current))) return;
		const policy = current.thinking;
		if (!policy) return;
		if (explicit !== undefined) {
			const available = policy.efforts.includes(explicit) || (explicit === "off" && !policy.requiresEffort);
			if (available && pi.getThinkingLevel() !== explicit) pi.setThinkingLevel(explicit);
			return;
		}
		const fresh = !ctx.sessionManager.getBranch().some((entry) => entry.type === "message");
		if (policy.defaultLevel && fresh && previous === selected.thinking?.defaultLevel && pi.getThinkingLevel() !== policy.defaultLevel) {
			pi.setThinkingLevel(policy.defaultLevel);
		}
	});
}
