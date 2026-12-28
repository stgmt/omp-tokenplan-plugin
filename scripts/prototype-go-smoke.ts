/**
 * Real SDK prototype smoke against the Go stub API:
 *   OMP_STUB_URL=http://127.0.0.1:8787 bun run scripts/prototype-go-smoke.ts
 */
import { registerPrototype } from "../src/prototype.ts";

const base = process.env.OMP_STUB_URL?.trim().replace(/\/+$/, "");
if (!base) throw new Error("OMP_STUB_URL is required");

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

const key = await registered!.config.oauth.login({
	async onAuth(info: { url: string }) {
		const code = new URL(info.url).searchParams.get("user_code");
		if (!code) throw new Error("no user_code in verification URL");
		const response = await fetch(`${base}/api/client/device/approve`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Test-User": "42" },
			body: JSON.stringify({ user_code: code, device_label: "go-stub smoke" }),
		});
		if (!response.ok) throw new Error(`approve failed: ${response.status}`);
	},
	sleep: async () => {},
});
if (!key) throw new Error("no API key issued");

const models = await registered!.config.fetchDynamicModels(key);
if (!models.some((model: any) => model.id === "deepseek-v4.1-flash")) {
	throw new Error("model list did not include deepseek-v4.1-flash");
}

const usage = await registered!.config.usage.fetchUsage({ credential: { type: "api_key", apiKey: key } });
const used = usage.limits.map((limit: any) => limit.amount.used);
if (used.length !== 2 || used[0] !== 25 || used[1] !== 50) {
	throw new Error(`unexpected usage: ${JSON.stringify(used)}`);
}

console.log("OMP SDK prototype smoke: OK");
