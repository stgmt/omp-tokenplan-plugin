/**
 * tokenplan gateway provider: /v1/models DTO → ProviderModelConfig mapping,
 * per the omp-tokenplan-plugin specification. Pure functions, no OMP imports,
 * so they stay unit-testable in isolation.
 */

/** Production gateway; TOKENPLAN_BASE_URL replaces it (see resolveBaseUrl). */
export const BASE_URL = "https://tokenplan.aipomogator.ru/v1";
export const BASE_URL_ENV_VAR = "TOKENPLAN_BASE_URL";
export const PROVIDER = "tokenplan";
export const ENV_VAR = "TOKENPLAN_API_KEY";

const FALLBACK_CONTEXT_WINDOW = 1_048_576;
const FALLBACK_MAX_TOKENS = 384_000;
/**
 * Reasoning levels offered in /model: OMP's own range for openai-responses
 * plus "max", the default. The user can still pick any other level.
 */
const THINKING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const DEFAULT_THINKING_LEVEL = "max";

/** Gateway address: TOKENPLAN_BASE_URL when set (tests, staging), production otherwise. */
export function resolveBaseUrl(): string {
	return process.env[BASE_URL_ENV_VAR]?.trim().replace(/\/+$/, "") || BASE_URL;
}

/** Wire shape of one entry in GET /v1/models `data` (models.dev v2 форма шлюза). */
export interface TokenplanModelDto {
	id?: string;
	name?: string;
	description?: string;
	limit?: { context?: number; output?: number };
	capabilities?: { reasoning?: { supported?: boolean; effort?: string[] } };
	modalities?: { input?: string[]; output?: string[] };
	[key: string]: unknown;
}

/** Minimal model config as consumed by registerProvider(). */
export interface ProviderModelShape {
	id: string;
	name: string;
	reasoning: boolean;
	/** Reasoning levels for /model and the default one; reasoning models only. */
	thinking?: { efforts: string[]; defaultLevel: string };
	input: string[];
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow: number;
	maxTokens: number;
	compat: { supportsReasoningEffort?: boolean; supportsStore?: boolean };
}

export const FAIL_CLOSED_ERROR = "tokenplan model fetch failed; refusing to advertise unverified models";

/**
 * Map one gateway model DTO to a provider model entry.
 * `id` stays bare — OMP renders it as `tokenplan/<id>` from the provider name.
 */
export function toProviderModel(dto: TokenplanModelDto): ProviderModelShape {
	const id = String(dto.id ?? "").trim();
	if (!id) throw new Error("tokenplan model entry without id");
	const input = Array.isArray(dto.modalities?.input) && dto.modalities.input.length > 0
		? dto.modalities.input.map(String)
		: ["text"];
	// Явный supported=false выключает reasoning; отсутствие capabilities у
	// стоковой модели сохраняет прежний выбор владельца: reasoning с max.
	const reasoning = dto.capabilities?.reasoning?.supported ?? true;
	const serverEfforts = Array.isArray(dto.capabilities?.reasoning?.effort)
		? dto.capabilities.reasoning.effort.map(String).filter(Boolean)
		: [];
	const efforts = serverEfforts.length > 0 ? serverEfforts : [...THINKING_EFFORTS];
	const defaultLevel = efforts.includes(DEFAULT_THINKING_LEVEL)
		? DEFAULT_THINKING_LEVEL
		: efforts[efforts.length - 1] ?? DEFAULT_THINKING_LEVEL;
	return {
		id,
		name: dto.name?.trim() || id,
		reasoning,
		...(reasoning ? { thinking: { efforts, defaultLevel } } : {}),
		input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: dto.limit?.context ?? FALLBACK_CONTEXT_WINDOW,
		maxTokens: dto.limit?.output ?? FALLBACK_MAX_TOKENS,
		compat: { supportsReasoningEffort: true, supportsStore: false },
	};
}

/**
 * GET {baseUrl}/models and map the catalog. Fail-closed: transport, status,
 * and payload-shape problems throw FAIL_CLOSED_ERROR; a malformed entry
 * (no id) throws its own error from toProviderModel. Either way the caller
 * never gets stale or partial data.
 */
export async function fetchModels(apiKey: string, baseUrl: string = resolveBaseUrl()): Promise<ProviderModelShape[]> {
	const url = `${baseUrl.replace(/\/+$/, "")}/models`;
	let res: Response;
	try {
		res = await fetch(url, {
			headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
			signal: AbortSignal.timeout(15_000),
		});
	} catch {
		throw new Error(FAIL_CLOSED_ERROR);
	}
	if (!res.ok) throw new Error(FAIL_CLOSED_ERROR);
	let body: unknown;
	try {
		body = await res.json();
	} catch {
		throw new Error(FAIL_CLOSED_ERROR);
	}
	const data = (body as { data?: unknown }).data;
	if (!Array.isArray(data) || data.length === 0) throw new Error(FAIL_CLOSED_ERROR);
	return data.map((dto) => toProviderModel(dto as TokenplanModelDto));
}
