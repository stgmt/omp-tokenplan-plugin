/**
 * Prototype HTTP client for the OMP integration. It calls the Go API with a
 * Bearer key, never puts the key in URLs, and maps usage to OMP's UsageReport
 * structural shape. No OMP imports: the extension stays bundleable and
 * testable without the runtime.
 */

export const OMP_API_ENV = "TOKENPLAN_OMP_API_URL";
export const DEFAULT_OMP_API = "https://tokenplan.aipomogator.ru";
const REQUEST_TIMEOUT_MS = 15_000;

export function resolveOmpApiBaseUrl(): string {
	return process.env[OMP_API_ENV]?.trim().replace(/\/+$/, "") || DEFAULT_OMP_API;
}

export interface DeviceStart {
	device_code: string;
	user_code: string;
	verification_url: string;
	expires_in: number;
	interval: number;
}

export interface DeviceToken {
	api_key: string;
	token_id: number;
	device_label: string;
}

export interface UsageWindowResponse {
	used_percent: number;
	limit_percent: number;
	resets_at: string;
}

export interface UsageResponse {
	account: { plan: string; period_end: string };
	weekly: UsageWindowResponse;
	monthly: UsageWindowResponse;
}

export interface DeviceInfo {
	token_id: number;
	device_label: string;
	created_at: string;
	last_used_at?: string;
	revoked_at?: string;
}

export interface UsageAmount {
	used?: number;
	limit?: number;
	remaining?: number;
	usedFraction?: number;
	remainingFraction?: number;
	unit: "percent";
}

export interface UsageLimit {
	id: string;
	label: string;
	scope: { provider: string; windowId?: string };
	window: { id: string; label: string; durationMs?: number; resetsAt?: number };
	amount: UsageAmount;
}

export interface UsageReport {
	provider: string;
	fetchedAt: number;
	limits: UsageLimit[];
}

/** Normalized credential OMP passes to a registered usage provider. */
export interface UsageCredential {
	type: "api_key" | "oauth";
	apiKey?: string;
	accessToken?: string;
}

/** Resolve the bearer token from OMP's usage credential, never from an object. */
export function usageCredentialKey(credential: UsageCredential): string | undefined {
	return credential.apiKey?.trim() || credential.accessToken?.trim() || undefined;
}

export interface DeviceLoginCallbacks {
	onAuth?(info: { url: string; instructions?: string }): void | Promise<void>;
	onProgress?(message: string): void;
	onPrompt?(prompt: { message: string; placeholder?: string }): Promise<string>;
	sleep?(ms: number): Promise<void>;
}

type ErrorBody = { error?: string; message?: string };

async function request<T>(base: string, path: string, init: RequestInit, key?: string): Promise<T> {
	const headers = new Headers(init.headers);
	headers.set("Accept", "application/json");
	if (init.body !== undefined) headers.set("Content-Type", "application/json");
	if (key) headers.set("Authorization", `Bearer ${key}`);
	let response: Response;
	try {
		response = await fetch(`${base}${path}`, {
			...init,
			headers,
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
	} catch {
		throw new Error("tokenplan API unavailable");
	}
	if (!response.ok) {
		let body: ErrorBody = {};
		try {
			body = (await response.json()) as ErrorBody;
		} catch {
			// Keep the typed fallback; never echo response bodies into logs.
		}
		throw new Error(body.error || body.message || `tokenplan API error ${response.status}`);
	}
	return (await response.json()) as T;
}

export function defaultDeviceLabel(): string {
	const host = process.env.COMPUTERNAME ?? process.env.HOSTNAME ?? "host";
	return `OMP · ${process.platform} · ${host}`;
}

export async function startDevice(base: string, label: string = defaultDeviceLabel()): Promise<DeviceStart> {
	return request<DeviceStart>(base, "/api/client/device/start", {
		method: "POST",
		body: JSON.stringify({ device_label: label }),
	});
}

export async function pollDeviceToken(
	base: string,
	deviceCode: string,
): Promise<{ token: DeviceToken } | { pending: true }> {
	try {
		const token = await request<DeviceToken>(
			base,
			"/api/client/device/token",
			{ method: "POST", body: JSON.stringify({ device_code: deviceCode }) },
		);
		return { token };
	} catch (error) {
		const code = error instanceof Error ? error.message : "";
		if (code === "authorization_pending" || code === "slow_down") return { pending: true };
		throw error;
	}
}

const defaultSleep = (ms: number) => {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
};

/**
 * Shared device login used by oauth.login and the installer. The caller owns
 * the browser approval; this function only starts the flow, advertises the URL,
 * polls, and returns the one-time API key.
 */
export async function loginWithDeviceFlow(
	base: string,
	callbacks: DeviceLoginCallbacks,
): Promise<string> {
	const start = await startDevice(base);
	await callbacks.onAuth?.({
		url: `${start.verification_url}?user_code=${encodeURIComponent(start.user_code)}`,
		instructions: "Подтвердите вход в Telegram на странице Tokenplan",
	});
	callbacks.onProgress?.("Ожидаю подтверждение входа…");
	const sleep = callbacks.sleep ?? defaultSleep;
	const interval = Math.max(1, start.interval || 5) * 1000;
	const deadline = Date.now() + Math.max(1, start.expires_in) * 1000;
	while (Date.now() < deadline) {
		const result = await pollDeviceToken(base, start.device_code);
		if ("token" in result) return result.token.api_key;
		await sleep(interval);
	}
	throw new Error("expired_token");
}

export async function fetchUsage(base: string, key: string): Promise<UsageResponse> {
	return request<UsageResponse>(base, "/api/client/usage", { method: "GET" }, key);
}

export async function listDevices(base: string, key: string): Promise<DeviceInfo[]> {
	const body = await request<{ data: DeviceInfo[] }>(base, "/api/client/devices", { method: "GET" }, key);
	return body.data;
}

export async function revokeDevice(base: string, key: string, tokenId: number): Promise<void> {
	await request<{ revoked: boolean }>(base, `/api/client/devices/${tokenId}`, { method: "DELETE" }, key);
}

/** Map the Go usage response to OMP's UsageReport. Percent is relative to each quota. */
export function toUsageReport(usage: UsageResponse): UsageReport {
	const amount = (window: UsageWindowResponse): UsageAmount => ({
		used: window.used_percent,
		limit: 100,
		remaining: Math.max(0, 100 - window.used_percent),
		usedFraction: Math.max(0, Math.min(1, window.used_percent / 100)),
		remainingFraction: Math.max(0, Math.min(1, 1 - window.used_percent / 100)),
		unit: "percent",
	});
	return {
		provider: "tokenplan",
		fetchedAt: Date.now(),
		limits: [
			{
				id: "week",
				label: "Неделя",
				scope: { provider: "tokenplan", windowId: "week" },
				window: {
					id: "week",
					label: "Неделя",
					durationMs: 7 * 24 * 60 * 60 * 1000,
					resetsAt: Date.parse(usage.weekly.resets_at),
				},
				amount: amount(usage.weekly),
			},
			{
				id: "month",
				label: "Месяц",
				scope: { provider: "tokenplan", windowId: "month" },
				window: {
					id: "month",
					label: "Месяц",
					durationMs: 30 * 24 * 60 * 60 * 1000,
					resetsAt: Date.parse(usage.monthly.resets_at),
				},
				amount: amount(usage.monthly),
			},
		],
	};
}
