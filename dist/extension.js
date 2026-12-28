// @bun
// src/extension.ts
import { isDeepStrictEqual } from "util";
// package.json
var engines = {
  omp: ">=19.8.15"
};

// src/model.ts
var BASE_URL = "https://tokenplan.aipomogator.ru/v1";
var BASE_URL_ENV_VAR = "TOKENPLAN_BASE_URL";
var PROVIDER = "tokenplan";
var ENV_VAR = "TOKENPLAN_API_KEY";
var HOST_EFFORTS = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);
function resolveBaseUrl() {
  return process.env[BASE_URL_ENV_VAR]?.trim().replace(/\/+$/, "") || BASE_URL;
}
var FAIL_CLOSED_ERROR = "tokenplan model fetch failed; refusing to advertise unverified models";

class UnsupportedModel extends Error {
}
function catalogId(dto) {
  if (typeof dto?.id !== "string" || !dto.id.trim())
    throw new Error("tokenplan model entry without id");
  return dto.id.trim();
}
function toProviderModel(dto) {
  const id = catalogId(dto);
  const policy = dto.capabilities?.reasoning;
  const levels = policy?.effort === undefined ? [] : policy.effort;
  const initial = policy?.default_effort;
  if (!Array.isArray(levels) || new Set(levels).size !== levels.length || levels.some((level) => level !== "none" && !HOST_EFFORTS.has(level)) || policy !== undefined && policy?.supported !== levels.length > 0 || (levels.length ? !initial || !levels.includes(initial) : initial != null)) {
    throw new Error("invalid tokenplan reasoning policy");
  }
  if (dto.limit == null)
    throw new UnsupportedModel("tokenplan model has no declared limits");
  const { context, output } = dto.limit;
  if (!context || !output || !Number.isSafeInteger(context) || !Number.isSafeInteger(output) || output < 1 || context < output) {
    throw new Error("tokenplan model is missing valid limits");
  }
  const input = Array.isArray(dto.modalities?.input) ? dto.modalities.input.filter((value) => value === "text" || value === "image") : [];
  const outputs = dto.modalities?.output;
  if (!input.length || outputs !== undefined && (!Array.isArray(outputs) || !outputs.includes("text"))) {
    throw new UnsupportedModel("tokenplan model does not support OMP input or output");
  }
  const efforts = levels.filter((level) => level !== "none");
  const reasoning = efforts.length > 0;
  const canDisable = levels.includes("none");
  return {
    id,
    name: dto.name?.trim() || id,
    reasoning,
    ...reasoning ? {
      thinking: {
        mode: "effort",
        efforts,
        requiresEffort: !canDisable,
        defaultLevel: initial === "none" ? "off" : initial ?? undefined
      }
    } : {},
    input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: context,
    maxTokens: output,
    compat: {
      thinkingFormat: "openai",
      sessionHeader: "X-Tokenplan-Session-ID",
      supportsReasoningEffort: reasoning,
      supportsStore: false,
      ...canDisable ? { reasoningDisableMode: "none-effort" } : {},
      ...canDisable && !reasoning ? { extraBody: { reasoning_effort: "none" } } : {}
    }
  };
}
async function fetchModels(apiKey, baseUrl = resolveBaseUrl()) {
  const url = `${baseUrl.replace(/\/+$/, "")}/models`;
  let res;
  try {
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      signal: AbortSignal.timeout(15000),
      redirect: "error"
    });
  } catch {
    throw new Error(FAIL_CLOSED_ERROR);
  }
  if (!res.ok)
    throw new Error(FAIL_CLOSED_ERROR);
  let body;
  try {
    body = await res.json();
  } catch {
    throw new Error(FAIL_CLOSED_ERROR);
  }
  const data = body?.data;
  if (!Array.isArray(data))
    throw new Error(FAIL_CLOSED_ERROR);
  const ids = new Set;
  const models = [];
  for (const dto of data) {
    const id = catalogId(dto);
    if (ids.has(id))
      throw new Error(FAIL_CLOSED_ERROR);
    ids.add(id);
    try {
      models.push(toProviderModel(dto));
    } catch (error) {
      if (!(error instanceof UnsupportedModel))
        throw error;
    }
  }
  if (!models.length)
    throw new Error(FAIL_CLOSED_ERROR);
  return models;
}

// src/omp-api.ts
var OMP_API_ENV = "TOKENPLAN_OMP_API_URL";
var DEFAULT_OMP_API = "https://tokenplan.aipomogator.ru";
var REQUEST_TIMEOUT_MS = 15000;
function resolveOmpApiBaseUrl() {
  return process.env[OMP_API_ENV]?.trim().replace(/\/+$/, "") || DEFAULT_OMP_API;
}
function usageCredentialKey(credential) {
  return credential.apiKey?.trim() || credential.accessToken?.trim() || undefined;
}
async function request(base, path, init, key) {
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  if (init.body !== undefined)
    headers.set("Content-Type", "application/json");
  if (key)
    headers.set("Authorization", `Bearer ${key}`);
  let response;
  try {
    response = await fetch(`${base}${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
  } catch {
    throw new Error("tokenplan API unavailable");
  }
  if (!response.ok) {
    let body = {};
    try {
      body = await response.json();
    } catch {}
    throw new Error(body.error || body.message || `tokenplan API error ${response.status}`);
  }
  return await response.json();
}
function defaultDeviceLabel() {
  const host = process.env.COMPUTERNAME ?? process.env.HOSTNAME ?? "host";
  return `OMP \xB7 ${process.platform} \xB7 ${host}`;
}
async function startDevice(base, label = defaultDeviceLabel()) {
  return request(base, "/api/client/device/start", {
    method: "POST",
    body: JSON.stringify({ device_label: label })
  });
}
async function pollDeviceToken(base, deviceCode) {
  try {
    const token = await request(base, "/api/client/device/token", { method: "POST", body: JSON.stringify({ device_code: deviceCode }) });
    return { token };
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "authorization_pending" || code === "slow_down")
      return { pending: true };
    throw error;
  }
}
var defaultSleep = (ms) => {
  const { promise, resolve } = Promise.withResolvers();
  setTimeout(resolve, ms);
  return promise;
};
async function loginWithDeviceFlow(base, callbacks) {
  const start = await startDevice(base);
  await callbacks.onAuth?.({
    url: `${start.verification_url}?user_code=${encodeURIComponent(start.user_code)}`,
    instructions: "\u041F\u043E\u0434\u0442\u0432\u0435\u0440\u0434\u0438\u0442\u0435 \u0432\u0445\u043E\u0434 \u0432 Telegram \u043D\u0430 \u0441\u0442\u0440\u0430\u043D\u0438\u0446\u0435 Tokenplan"
  });
  callbacks.onProgress?.("\u041E\u0436\u0438\u0434\u0430\u044E \u043F\u043E\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0435\u043D\u0438\u0435 \u0432\u0445\u043E\u0434\u0430\u2026");
  const sleep = callbacks.sleep ?? defaultSleep;
  const interval = Math.max(1, start.interval || 5) * 1000;
  const deadline = Date.now() + Math.max(1, start.expires_in) * 1000;
  while (Date.now() < deadline) {
    const result = await pollDeviceToken(base, start.device_code);
    if ("token" in result)
      return result.token.api_key;
    await sleep(interval);
  }
  throw new Error("expired_token");
}
async function fetchUsage(base, key) {
  return request(base, "/api/client/usage", { method: "GET" }, key);
}
function toUsageReport(usage) {
  const amount = (window) => ({
    used: window.used_percent,
    limit: 100,
    remaining: Math.max(0, 100 - window.used_percent),
    usedFraction: Math.max(0, Math.min(1, window.used_percent / 100)),
    remainingFraction: Math.max(0, Math.min(1, 1 - window.used_percent / 100)),
    unit: "percent"
  });
  return {
    provider: "tokenplan",
    fetchedAt: Date.now(),
    limits: [
      {
        id: "week",
        label: "\u041D\u0435\u0434\u0435\u043B\u044F",
        scope: { provider: "tokenplan", windowId: "week" },
        window: {
          id: "week",
          label: "\u041D\u0435\u0434\u0435\u043B\u044F",
          durationMs: 7 * 24 * 60 * 60 * 1000,
          resetsAt: Date.parse(usage.weekly.resets_at)
        },
        amount: amount(usage.weekly)
      },
      {
        id: "month",
        label: "\u041C\u0435\u0441\u044F\u0446",
        scope: { provider: "tokenplan", windowId: "month" },
        window: {
          id: "month",
          label: "\u041C\u0435\u0441\u044F\u0446",
          durationMs: 30 * 24 * 60 * 60 * 1000,
          resetsAt: Date.parse(usage.monthly.resets_at)
        },
        amount: amount(usage.monthly)
      }
    ]
  };
}

// src/settings.ts
import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
var PLUGIN_NAME = "omp-tokenplan-plugin";
var SETTING_ID = "apiKey";
var LOCK_NAME = "omp-plugins.lock.json";
var OVERRIDES_NAME = "plugin-overrides.json";
var PROJECT_BASES = [".omp", ".claude", ".codex", ".gemini"];
function readJson(file) {
  try {
    if (!existsSync(file))
      return;
    return JSON.parse(readFileSync(file, "utf-8"));
  } catch {
    return;
  }
}
function apiKeyFrom(doc) {
  if (!doc || typeof doc !== "object")
    return;
  const settings = doc.settings;
  if (!settings || typeof settings !== "object")
    return;
  const entry = settings[PLUGIN_NAME];
  if (!entry || typeof entry !== "object")
    return;
  const value = entry[SETTING_ID];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
function globalLockCandidates() {
  const profile = (process.env.OMP_PROFILE ?? process.env.PI_PROFILE)?.trim() || undefined;
  const configDir = process.env.PI_CONFIG_DIR?.trim() || ".omp";
  const profileParts = profile ? ["profiles", profile] : [];
  const candidates = [];
  if (process.platform === "linux" || process.platform === "darwin") {
    const xdg = process.env.XDG_DATA_HOME;
    if (xdg)
      candidates.push(join(xdg, "omp", ...profileParts, "plugins", LOCK_NAME));
  }
  candidates.push(join(homedir(), configDir, ...profileParts, "plugins", LOCK_NAME));
  return candidates;
}
function resolveApiKey(cwd = process.cwd()) {
  for (const base of PROJECT_BASES) {
    const key = apiKeyFrom(readJson(join(cwd, base, OVERRIDES_NAME)));
    if (key)
      return key;
  }
  for (const lock of globalLockCandidates()) {
    const key = apiKeyFrom(readJson(lock));
    if (key)
      return key;
  }
  return process.env[ENV_VAR]?.trim() || undefined;
}

// src/extension.ts
function checkHost(api) {
  const sdk = api.pi;
  const registry = sdk?.ModelRegistry?.prototype;
  const required = [
    api.setLabel,
    api.registerProvider,
    api.on,
    api.getThinkingLevel,
    api.setThinkingLevel,
    api.setModel,
    registry?.awaitBackgroundRefresh,
    registry?.refreshDiscoverableProviders,
    registry?.find,
    sdk?.SessionManager?.prototype?.getBranch
  ];
  if (!sdk?.VERSION || !Bun.semver.satisfies(sdk.VERSION, engines.omp) || required.some((fn) => typeof fn !== "function")) {
    throw new Error(`Tokenplan requires OMP ${engines.omp} with provider-scoped model refresh. Please update OMP.`);
  }
}
function launchThinking(model) {
  let suffix;
  for (let i = 2;i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg === "--")
      break;
    if (arg === "--thinking")
      return process.argv[i + 1];
    if (arg.startsWith("--thinking="))
      return arg.slice("--thinking=".length);
    const selector = arg === "--model" ? process.argv[i + 1] : arg.startsWith("--model=") ? arg.slice(8) : undefined;
    if (selector?.startsWith(`${PROVIDER}/${model.id}:`) || selector?.startsWith(`${model.id}:`)) {
      suffix = selector.split(":").at(-1);
    }
  }
  return suffix;
}
async function tokenplanExtension(pi) {
  checkHost(pi);
  pi.setLabel("Tokenplan Gateway");
  const apiKey = resolveApiKey();
  const baseUrl = resolveBaseUrl();
  const apiBaseUrl = resolveOmpApiBaseUrl();
  pi.registerProvider(PROVIDER, {
    baseUrl,
    api: "openai-completions",
    authHeader: true,
    ...apiKey ? { apiKey } : {},
    models: [],
    async fetchDynamicModels(key) {
      if (!key)
        return [];
      return fetchModels(key, baseUrl);
    },
    oauth: {
      name: "Tokenplan",
      async login(callbacks) {
        return loginWithDeviceFlow(apiBaseUrl, callbacks);
      },
      getApiKey: (credentials) => credentials
    },
    usage: {
      id: PROVIDER,
      async fetchUsage({ credential }) {
        const key = usageCredentialKey(credential);
        if (!key)
          return null;
        return toUsageReport(await fetchUsage(apiBaseUrl, key));
      }
    }
  });
  pi.on("session_start", async (_event, ctx) => {
    await ctx.modelRegistry.awaitBackgroundRefresh();
    await ctx.modelRegistry.refreshDiscoverableProviders([PROVIDER], "online");
    const selected = ctx.model;
    if (!selected || selected.provider !== PROVIDER)
      return;
    const current = ctx.modelRegistry.find(PROVIDER, selected.id);
    if (!current || current.id !== selected.id || current.provider !== PROVIDER || isDeepStrictEqual(selected, current))
      return;
    const previous = pi.getThinkingLevel();
    const explicit = ctx.agent.kind === "main" ? launchThinking(selected) : undefined;
    if (!await pi.setModel(current))
      return;
    const policy = current.thinking;
    if (!policy)
      return;
    if (explicit !== undefined) {
      const available = policy.efforts.includes(explicit) || explicit === "off" && !policy.requiresEffort;
      if (available && pi.getThinkingLevel() !== explicit)
        pi.setThinkingLevel(explicit);
      return;
    }
    const fresh = !ctx.sessionManager.getBranch().some((entry) => entry.type === "message");
    if (policy.defaultLevel && fresh && previous === selected.thinking?.defaultLevel && pi.getThinkingLevel() !== policy.defaultLevel) {
      pi.setThinkingLevel(policy.defaultLevel);
    }
  });
}
export {
  tokenplanExtension as default
};
