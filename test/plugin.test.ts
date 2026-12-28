import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tokenplanExtension from "../src/extension.ts";
import { FAIL_CLOSED_ERROR, fetchModels, toProviderModel } from "../src/model.ts";

const PROD = "https://tokenplan.aipomogator.ru/v1";
const ENV_NAMES = [
	"TOKENPLAN_BASE_URL",
	"TOKENPLAN_API_KEY",
	"HOME",
	"USERPROFILE",
	"PI_CONFIG_DIR",
	"OMP_PROFILE",
	"PI_PROFILE",
	"XDG_DATA_HOME",
];

const realFetch = globalThis.fetch;
let savedEnv: Record<string, string | undefined>;
let home: string;
let blocked: string[];

beforeEach(() => {
	savedEnv = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));
	for (const name of ENV_NAMES) delete process.env[name];
	// The owner's own omp settings stay out of reach: an empty home.
	home = mkdtempSync(join(tmpdir(), "tokenplan-plugin-"));
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	blocked = [];
	globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.hostname !== "127.0.0.1") {
			blocked.push(url.href);
			return Promise.reject(new Error(`test fetch reaches only 127.0.0.1, not ${url.href}`));
		}
		return realFetch(input, init);
	}) as typeof fetch;
});

afterEach(() => {
	globalThis.fetch = realFetch;
	for (const name of ENV_NAMES) {
		if (savedEnv[name] === undefined) delete process.env[name];
		else process.env[name] = savedEnv[name];
	}
	rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

interface Registered {
	name: string;
	config: {
		baseUrl: string;
		apiKey?: string;
		fetchDynamicModels(apiKey?: string): Promise<ReturnType<typeof toProviderModel>[]>;
	};
}

type Host = Parameters<typeof tokenplanExtension>[0];

function hostAPI(): Host {
	return {
		pi: {
			VERSION: "19.8.15",
			ModelRegistry: {
				prototype: {
					async awaitBackgroundRefresh() {},
					async refreshDiscoverableProviders() {},
					find() { return undefined; },
				},
			},
			SessionManager: { prototype: { getBranch: () => [] } },
		},
		setLabel() {},
		on() {},
		getThinkingLevel() { return undefined; },
		setThinkingLevel() {},
		async setModel() { return true; },
		registerProvider() {},
	};
}

test("manual installs fail before registration on an older host or an incomplete SDK", async () => {
	for (const change of [
		(host: Host) => { host.pi.VERSION = "17.3.0"; },
		(host: Host) => { host.pi.VERSION = "19.8.14"; },
		(host: Host) => { Reflect.deleteProperty(host.pi.ModelRegistry.prototype, "refreshDiscoverableProviders"); },
		(host: Host) => { Reflect.deleteProperty(host.pi.ModelRegistry.prototype, "awaitBackgroundRefresh"); },
		(host: Host) => { Reflect.deleteProperty(host.pi.ModelRegistry.prototype, "find"); },
		(host: Host) => { Reflect.deleteProperty(host.pi.SessionManager.prototype, "getBranch"); },
		(host: Host) => { Reflect.deleteProperty(host, "setThinkingLevel"); },
		(host: Host) => { Reflect.deleteProperty(host, "pi"); },
	]) {
		const host = hostAPI();
		const events: string[] = [];
		host.on = () => { events.push("handler"); };
		host.registerProvider = () => { events.push("provider"); };
		change(host);
		await expect(tokenplanExtension(host)).rejects.toThrow("Tokenplan requires OMP >=19.8.15");
		expect(events).toHaveLength(0);
	}
});

async function register(): Promise<Registered> {
	const registered: Registered[] = [];
	await tokenplanExtension({
		...hostAPI(),
		registerProvider(name, config) {
			registered.push({ name, config });
		},
	});
	expect(registered).toHaveLength(1);
	return registered[0]!;
}

test("without TOKENPLAN_BASE_URL the provider points at production", async () => {
	const { name, config } = await register();
	expect(name).toBe("tokenplan");
	expect(config.baseUrl).toBe(PROD);
	expect(config.apiKey).toBeUndefined();
});

test("a blank TOKENPLAN_BASE_URL means production too", async () => {
	process.env.TOKENPLAN_BASE_URL = "  ";
	expect((await register()).config.baseUrl).toBe(PROD);
});

test("refresh waits for startup and targets only Tokenplan without replacing another provider or a resumed preference", async () => {
	let start!: Parameters<Host["on"]>[1];
	const events: string[] = [];
	const previous = {
		provider: "tokenplan",
		...toProviderModel({
			...base,
			capabilities: { reasoning: { supported: true, effort: ["high", "max"], default_effort: "high" } },
		}),
	};
	const next = {
		provider: "tokenplan",
		...toProviderModel({
			...base,
			capabilities: { reasoning: { supported: true, effort: ["low", "high", "max"], default_effort: "low" } },
		}),
	};
	await tokenplanExtension({
		...hostAPI(),
		on(type, callback) {
			expect(type).toBe("session_start");
			start = callback;
		},
		async setModel(model) {
			expect(model).toBe(next);
			events.push("bind");
			return true;
		},
		getThinkingLevel() { return "high"; },
		setThinkingLevel(level) { events.push(level); },
	});
	const registry = {
		async awaitBackgroundRefresh() { events.push("ready"); },
		async refreshDiscoverableProviders(providers: string[], strategy: string) {
			expect(providers).toEqual(["tokenplan"]);
			expect(strategy).toBe("online");
			events.push("refresh");
		},
		find(provider: string, id: string) {
			expect([provider, id]).toEqual(["tokenplan", previous.id]);
			return next;
		},
	};
	for (const [model, resumed, changes] of [
		[{ ...previous, provider: "native" }, false, []],
		[{ ...next }, false, []],
		[previous, true, ["bind"]],
		[previous, false, ["bind", "low"]],
	] as const) {
		events.length = 0;
		await start({}, { model, agent: { kind: "main" }, modelRegistry: registry, sessionManager: { getBranch: () => resumed ? [{ type: "message" }] : [] } });
		expect(events).toEqual(["ready", "refresh", ...changes]);
	}
});

test("TOKENPLAN_BASE_URL replaces the address for the provider and the model list", async () => {
	const seen: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			seen.push(`${req.method} ${new URL(req.url).pathname} ${req.headers.get("authorization")}`);
			return Response.json({
				data: [{ id: "deepseek-flash", limit: { context: 7000, output: 700 }, modalities: { input: ["text"] } }],
			});
		},
	});
	try {
		const base = `http://127.0.0.1:${server.port}/v1`;
		process.env.TOKENPLAN_BASE_URL = ` ${base}/ `;
		const { config } = await register();
		expect(config.baseUrl).toBe(base);
		// The model list keeps the address the provider was registered with.
		process.env.TOKENPLAN_BASE_URL = "http://127.0.0.2:9/v1";
		const models = await config.fetchDynamicModels("sk-test");
		expect(models.map((m) => m.id)).toEqual(["deepseek-flash"]);
		expect(seen).toEqual(["GET /v1/models Bearer sk-test"]);
		expect(blocked).toEqual([]);
	} finally {
		server.stop(true);
	}
});

const base = { id: "custom-model", limit: { context: 8192, output: 1024 }, modalities: { input: ["text", "image"] } };

test("advertise only declared levels and the server default", () => {
	for (const [effort, chosen] of [
		[["low", "high", "max"], "low"],
		[["medium", "high"], "high"],
		[["minimal"], "minimal"],
	] as const) {
		const m = toProviderModel({
			...base,
			capabilities: { reasoning: { supported: true, effort: [...effort], default_effort: chosen } },
		});
		expect(m.thinking).toMatchObject({ mode: "effort", efforts: [...effort], defaultLevel: chosen });
		expect(m.reasoning).toBe(true);
		expect(m.compat.sessionHeader).toBe("X-Tokenplan-Session-ID");
		expect(m.contextWindow).toBe(8192);
		expect(m.maxTokens).toBe(1024);
		expect(m.input).toEqual(["text", "image"]);
	}
});

test("incomplete or conflicting records never advertise invented limits or levels", () => {
	expect(() => toProviderModel({ id: "bare" })).toThrow();
	for (const effort of [[], ["low", "low"], ["other"], ["low", "other"]]) {
		expect(() => toProviderModel({ ...base, capabilities: { reasoning: { supported: true, effort } } })).toThrow();
	}
	expect(() =>
		toProviderModel({
			...base,
			capabilities: { reasoning: { supported: true, effort: ["high"], default_effort: "low" } },
		}),
	).toThrow();
	expect(() => toProviderModel({ ...base, modalities: { input: ["audio"] } })).toThrow();
	expect(() => toProviderModel({ ...base, limit: { context: 10, output: 20 } })).toThrow();
	expect(toProviderModel(base).thinking).toBeUndefined();
});

test("a model without reasoning gets no reasoning level", () => {
	const model = toProviderModel({
		...base,
		id: "plain",
		capabilities: { reasoning: { supported: false, effort: [] } },
	});
	expect(model.reasoning).toBe(false);
	expect(model.compat.sessionHeader).toBe("X-Tokenplan-Session-ID");
	expect(model.thinking).toBeUndefined();
});

test("the server can offer off, including as the default or the only option", () => {
	const off = toProviderModel({
		...base,
		capabilities: {
			reasoning: {
				supported: true,
				effort: ["none", "high"],
				default_effort: "none",
			},
		},
	});
	expect(off.thinking).toEqual({ mode: "effort", efforts: ["high"], requiresEffort: false, defaultLevel: "off" });
	expect(off.compat).toMatchObject({ thinkingFormat: "openai", reasoningDisableMode: "none-effort" });
	const fixed = toProviderModel({
		...base,
		capabilities: {
			reasoning: {
				supported: true,
				effort: ["none"],
				default_effort: "none",
			},
		},
	});
	expect(fixed.thinking).toBeUndefined();
	expect(fixed.compat.extraBody).toEqual({ reasoning_effort: "none" });
});

test("mixed catalogs retain compatible rows without borrowing metadata from other models", async () => {
	let data: unknown[] = [
		{ id: "bare" },
		{ ...base, id: "voice", modalities: { input: ["audio"] } },
		{ ...base, id: "voice-output", modalities: { input: ["text"], output: ["audio"] } },
		{
			...base,
			id: "ok",
			capabilities: { reasoning: { supported: true, effort: ["max", "medium"], default_effort: "max" } },
		},
	];
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ data }) });
	try {
		const read = () => fetchModels("fixture", `http://127.0.0.1:${server.port}/v1`);
		const result = await read();
		expect(result.map((m) => m.id)).toEqual(["ok"]);
		expect(result[0]?.thinking).toMatchObject({
			efforts: ["max", "medium"],
			defaultLevel: "max",
			requiresEffort: true,
		});
		data = data.slice(0, 3);
		await expect(read()).rejects.toThrow(FAIL_CLOSED_ERROR);
		for (const rows of [[], [base, base], [base, { id: base.id }], [base, null], [base, { id: 8 }]]) {
			data = rows;
			await expect(read()).rejects.toThrow();
		}
		for (const reasoning of [
			{ supported: true, effort: ["low"] },
			{ supported: false, effort: ["low"], default_effort: "low" },
			{ supported: true, effort: ["other"], default_effort: "other" },
			{ supported: true, effort: ["high", "high"], default_effort: "high" },
			{ supported: true, effort: ["high"], default_effort: "low" },
		]) {
			data = [base, { ...base, id: "broken", capabilities: { reasoning } }];
			await expect(read()).rejects.toThrow("invalid tokenplan reasoning policy");
		}
		expect(blocked).toEqual([]);
	} finally {
		server.stop(true);
	}
});

test("catalog-shaped DTO maps name, limit, modalities and server efforts", () => {
	const model = toProviderModel({
		id: "deepseek-flash",
		name: "DeepSeek V4.1 Flash",
		description: "October 17 update",
		limit: { context: 1000000, output: 384000 },
		capabilities: { reasoning: { supported: true, effort: ["low", "high", "max"], default_effort: "high" } },
		modalities: { input: ["text", "image"], output: ["text"] },
	});
	expect(model.name).toBe("DeepSeek V4.1 Flash");
	expect(model.contextWindow).toBe(1000000);
	expect(model.maxTokens).toBe(384000);
	expect(model.input).toEqual(["text", "image"]);
	expect(model.thinking).toMatchObject({ efforts: ["low", "high", "max"], defaultLevel: "high" });
});
