// @bun
// src/model.ts
var BASE_URL = "https://tokenplan.aipomogator.ru/v1";
var BASE_URL_ENV_VAR = "TOKENPLAN_BASE_URL";
var PROVIDER = "tokenplan";
var ENV_VAR = "TOKENPLAN_API_KEY";
var FALLBACK_CONTEXT_WINDOW = 1048576;
var FALLBACK_MAX_TOKENS = 384000;
var THINKING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];
var DEFAULT_THINKING_LEVEL = "max";
function resolveBaseUrl() {
  return process.env[BASE_URL_ENV_VAR]?.trim().replace(/\/+$/, "") || BASE_URL;
}
var FAIL_CLOSED_ERROR = "tokenplan model fetch failed; refusing to advertise unverified models";
function toProviderModel(dto) {
  const id = String(dto.id ?? "").trim();
  if (!id)
    throw new Error("tokenplan model entry without id");
  const input = Array.isArray(dto.modalities?.input) && dto.modalities.input.length > 0 ? dto.modalities.input.map(String) : ["text"];
  const reasoning = dto.capabilities?.reasoning?.supported ?? true;
  const serverEfforts = Array.isArray(dto.capabilities?.reasoning?.effort) ? dto.capabilities.reasoning.effort.map(String).filter(Boolean) : [];
  const efforts = serverEfforts.length > 0 ? serverEfforts : [...THINKING_EFFORTS];
  const defaultLevel = efforts.includes(DEFAULT_THINKING_LEVEL) ? DEFAULT_THINKING_LEVEL : efforts[efforts.length - 1] ?? DEFAULT_THINKING_LEVEL;
  return {
    id,
    name: dto.name?.trim() || id,
    reasoning,
    ...reasoning ? { thinking: { efforts, defaultLevel } } : {},
    input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: dto.limit?.context ?? FALLBACK_CONTEXT_WINDOW,
    maxTokens: dto.limit?.output ?? FALLBACK_MAX_TOKENS,
    compat: { supportsReasoningEffort: true, supportsStore: false }
  };
}
async function fetchModels(apiKey, baseUrl = resolveBaseUrl()) {
  const url = `${baseUrl.replace(/\/+$/, "")}/models`;
  let res;
  try {
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      signal: AbortSignal.timeout(15000)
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
  const data = body.data;
  if (!Array.isArray(data) || data.length === 0)
    throw new Error(FAIL_CLOSED_ERROR);
  return data.map((dto) => toProviderModel(dto));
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
async function tokenplanExtension(pi) {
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
}
export {
  tokenplanExtension as default
};
