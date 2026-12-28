import { afterEach, expect, test } from "bun:test";
import { registerPrototype } from "../src/prototype.ts";

let server: ReturnType<typeof Bun.serve> | undefined;
let authHeaders: string[] = [];

function mockApi(): string {
	authHeaders = [];
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			const url = new URL(req.url);
			if (url.pathname === "/api/client/device/start") {
				return Response.json({
					device_code: "device-code",
					user_code: "CODE",
					verification_url: `http://127.0.0.1:${server!.port}/omp/device`,
					expires_in: 30,
					interval: 1,
				});
			}
			if (url.pathname === "/api/client/device/token") {
				return Response.json({ api_key: "sk-test", token_id: 1, device_label: "test" });
			}
			if (url.pathname === "/api/client/usage") {
				authHeaders.push(req.headers.get("authorization") ?? "");
				return Response.json({
					account: { plan: "x10 (Про)", period_end: "2027-01-06T00:00:00Z" },
					weekly: { used_percent: 24, limit_percent: 50, resets_at: "2026-12-14T00:00:00Z" },
					monthly: { used_percent: 48, limit_percent: 100, resets_at: "2027-01-06T00:00:00Z" },
				});
			}
			if (url.pathname === "/v1/models") {
				authHeaders.push(req.headers.get("authorization") ?? "");
				return Response.json({
					data: [
						{
							id: "deepseek-v4.1-flash",
							name: "DeepSeek V4.1 Flash",
							limit: { context: 20000, output: 1000 },
							modalities: { input: ["text"] },
						},
					],
				});
			}
			return new Response("not found", { status: 404 });
		},
	});
	return `http://127.0.0.1:${server.port}`;
}

afterEach(() => {
	server?.stop(true);
	server = undefined;
});

test("SDK prototype logs in, sends Bearer, and maps weekly/monthly usage", async () => {
	const base = mockApi();
	let registered: { name: string; config: any } | undefined;
	await registerPrototype(
		{
			setLabel() {},
			registerProvider(name, config) {
				registered = { name, config };
			},
		},
		{ apiBaseUrl: base, gatewayBaseUrl: `${base}/v1` },
	);

	expect(registered?.name).toBe("tokenplan");
	expect(registered?.config.api).toBe("openai-completions");
	expect(registered?.config.authHeader).toBe(true);

	let authUrl = "";
	const key = await registered!.config.oauth.login({
		onAuth(info: { url: string }) {
			authUrl = info.url;
		},
		sleep: async () => {},
	});
	expect(authUrl).toContain("user_code=CODE");
	expect(key).toBe("sk-test");

	const models = await registered!.config.fetchDynamicModels(key);
	expect(models.map((model: any) => model.id)).toEqual(["deepseek-v4.1-flash"]);

	const usage = await registered!.config.usage.fetchUsage({
		credential: { type: "api_key", apiKey: key },
	});
	expect(usage.limits.map((limit: any) => limit.amount.used)).toEqual([24, 48]);
	expect(usage.limits.map((limit: any) => limit.window.label)).toEqual(["Неделя", "Месяц"]);
	expect(authHeaders).toContain("Bearer sk-test");
});

test("without a key the SDK prototype advertises no models and sends no request", async () => {
	const base = mockApi();
	let registered: { config: any } | undefined;
	await registerPrototype(
		{
			registerProvider(_name, config) {
				registered = { config };
			},
		},
		{ apiBaseUrl: base, gatewayBaseUrl: `${base}/v1` },
	);
	const models = await registered!.config.fetchDynamicModels();
	expect(models).toEqual([]);
	expect(authHeaders).toEqual([]);
});
