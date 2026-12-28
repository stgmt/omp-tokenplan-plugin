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

// Values the installed OMP protocol can represent. Never offer these by default.
const HOST_EFFORTS = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);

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
	capabilities?: { reasoning?: { supported?: boolean; effort?: string[]; default_effort?: string | null } };
	modalities?: { input?: string[]; output?: string[] };
	[key: string]: unknown;
}

/** Minimal model config as consumed by registerProvider(). */
export interface ProviderModelShape {
	id: string;
	name: string;
	reasoning: boolean;
	/** Reasoning levels for /model and the default one; reasoning models only. */
	thinking?: { mode: "effort"; efforts: string[]; defaultLevel?: string; requiresEffort: boolean };
	input: string[];
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow: number;
	maxTokens: number;
	compat: {
		supportsReasoningEffort: boolean;
		supportsStore: false;
		thinkingFormat: "openai";
		sessionHeader: "X-Tokenplan-Session-ID";
		reasoningDisableMode?: "none-effort";
		extraBody?: { reasoning_effort: "none" };
	};
}

export const FAIL_CLOSED_ERROR = "tokenplan model fetch failed; refusing to advertise unverified models";

/** Leaves a catalog row out only when OMP cannot run it. An invalid policy is a contract error. */
class UnsupportedModel extends Error {}

function catalogId(dto: TokenplanModelDto): string {
	if (typeof dto?.id !== "string" || !dto.id.trim()) throw new Error("tokenplan model entry without id");
	return dto.id.trim();
}

/**
 * Map one gateway model DTO to a provider model entry.
 * `id` stays bare — OMP renders it as `tokenplan/<id>` from the provider name.
 */
export function toProviderModel(dto: TokenplanModelDto): ProviderModelShape {
	const id = catalogId(dto);
	const policy = dto.capabilities?.reasoning;
	const levels = policy?.effort === undefined ? [] : policy.effort;
	const initial = policy?.default_effort;
	if (
		!Array.isArray(levels) ||
		new Set(levels).size !== levels.length ||
		levels.some((level) => level !== "none" && !HOST_EFFORTS.has(level)) ||
		(policy !== undefined && policy?.supported !== levels.length > 0) ||
		(levels.length ? !initial || !levels.includes(initial) : initial != null)
	) {
		throw new Error("invalid tokenplan reasoning policy");
	}

	// Base OpenAI rows can carry just an ID. Do not invent a window or text support.
	if (dto.limit == null) throw new UnsupportedModel("tokenplan model has no declared limits");
	const { context, output } = dto.limit;
	if (
		!context ||
		!output ||
		!Number.isSafeInteger(context) ||
		!Number.isSafeInteger(output) ||
		output < 1 ||
		context < output
	) {
		throw new Error("tokenplan model is missing valid limits");
	}
	const input = Array.isArray(dto.modalities?.input)
		? dto.modalities.input.filter((value) => value === "text" || value === "image")
		: [];
	const outputs = dto.modalities?.output;
	if (!input.length || (outputs !== undefined && (!Array.isArray(outputs) || !outputs.includes("text")))) {
		throw new UnsupportedModel("tokenplan model does not support OMP input or output");
	}

	// OMP exposes off separately from the positive effort ladder.
	const efforts = levels.filter((level) => level !== "none");
	const reasoning = efforts.length > 0;
	const canDisable = levels.includes("none");
	return {
		id,
		name: dto.name?.trim() || id,
		reasoning,
		...(reasoning
			? {
					thinking: {
						mode: "effort" as const,
						efforts,
						requiresEffort: !canDisable,
						defaultLevel: initial === "none" ? "off" : (initial ?? undefined),
					},
				}
			: {}),
		input,
		// OMP requires a cost record. Tokenplan usage comes from its own endpoint.
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: context,
		maxTokens: output,
		compat: {
			// A declared dialect prevents OMP from probing the user's paid model
			// with different encodings before dispatching the real question.
			thinkingFormat: "openai",
			// Use OMP's conversation UUID, not a per-request ID or shared cache key.
			sessionHeader: "X-Tokenplan-Session-ID",
			supportsReasoningEffort: reasoning,
			supportsStore: false,
			...(canDisable ? { reasoningDisableMode: "none-effort" as const } : {}),
			// A sole none has no positive ladder, but is still an explicit wire value.
			...(canDisable && !reasoning ? { extraBody: { reasoning_effort: "none" as const } } : {}),
		},
	};
}

/** Refuse invalid identities, policies and empty results. Skip only incompatible rows. */
export async function fetchModels(apiKey: string, baseUrl: string = resolveBaseUrl()): Promise<ProviderModelShape[]> {
	const url = `${baseUrl.replace(/\/+$/, "")}/models`;
	let res: Response;
	try {
		res = await fetch(url, {
			headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
			signal: AbortSignal.timeout(15_000),
			redirect: "error",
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
	const data = (body as { data?: unknown } | null)?.data;
	if (!Array.isArray(data)) throw new Error(FAIL_CLOSED_ERROR);
	const ids = new Set<string>();
	const models: ProviderModelShape[] = [];
	for (const dto of data) {
		const id = catalogId(dto);
		if (ids.has(id)) throw new Error(FAIL_CLOSED_ERROR);
		ids.add(id);
		try {
			models.push(toProviderModel(dto));
		} catch (error) {
			if (!(error instanceof UnsupportedModel)) throw error;
		}
	}
	if (!models.length) throw new Error(FAIL_CLOSED_ERROR);
	return models;
}
