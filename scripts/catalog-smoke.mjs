// РИСК: реальный процесс OMP, тестовый каталог и локальный поставщик Chat Completions.
// Проверяем HTTP на выходе клиента, а не исполнение модели или оплату.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const extension = resolve(import.meta.dirname, "../dist/extension.js");
const version = execFileSync("omp", ["--offline", "--version"], {
	encoding: "utf8",
	windowsHide: true,
	env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, OMP_SKIP_VERSION_CHECK: "1" },
}).trim();
assert.match(version, /^[0-9][a-zA-Z0-9._+~-]*$/);
const sessions = new Set();
const sessionHeaders = ["thread-id", "session-id", "x-opencode-session", "x-tokenplan-session-id"];
const models = [
	["deepseek-flash", ["low", "high", "max"]],
	["vendor-b", ["high", "medium", "minimal", "xhigh"]],
	["optional", ["high", "none", "low"]],
	["off-default", ["none", "medium"]],
	["off-only", ["none"]],
	["direct", []],
];
const catalog = models.map(([id, effort]) => ({
	id,
	name: "Example " + id,
	limit: { context: 180000, output: 512 },
	modalities: { input: ["text"] },
	capabilities: { reasoning: { supported: effort.length > 0, effort, default_effort: effort[0] ?? null } },
}));

// Inspect the same model and level selector OMP exposes to its RPC clients.
// Keep the installed profile while changing the catalog on the server.
async function checkRestart(home, env, model, policy, prompt, responseMarker, explicit) {
	const cmd = spawn("omp", [
		"--offline", "--no-lsp", "--allow-home", "--tools=", "--model", "tokenplan/" + model,
		...(explicit ? ["--thinking", explicit] : []),
		"--mode", "rpc",
	], {
		cwd: home, env, windowsHide: true, timeout: 40000, stdio: ["pipe", "pipe", "ignore"],
	});
	const closed = once(cmd, "close");
	const lines = createInterface({ input: cmd.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
	let ended = false;
	async function read() {
		const { done, value } = await lines.next();
		assert.ok(!done, "OMP RPC stopped without an answer");
		const event = JSON.parse(value);
		if (event.type === "agent_end") ended = true;
		return event;
	}
	async function rpc(type, args = {}) {
		cmd.stdin.write(JSON.stringify({ type, id: type, ...args }) + "\n");
		for (;;) {
			const event = await read();
			if (event.type !== "response" || event.id !== type) continue;
			assert.ok(event.success, type + " rejected");
			return event.data;
		}
	}
	try {
		const available = await rpc("get_available_models");
		const rows = available.models.filter((m) => m.provider === "tokenplan" && m.id === model);
		assert.equal(rows.length, 1);
		assert.equal(rows[0].thinking.defaultLevel, policy.default_effort, "stored profile retained an old default");
		const state = await rpc("get_state");
		assert.equal(state.model.provider, "tokenplan");
		assert.equal(state.model.id, model);
		assert.deepEqual((await rpc("get_available_thinking_levels")).levels.sort(), [...policy.effort].sort());
		assert.equal(state.thinkingLevel, explicit ?? policy.default_effort, "new chat started with the wrong level");
		await rpc("prompt", { message: prompt });
		while (!ended) await read();
		assert.equal((await rpc("get_last_assistant_text")).text.trim(), responseMarker);
		return state.sessionId;
	} finally {
		cmd.stdin.end();
		const [exit] = await closed;
		assert.equal(exit, 0);
	}
}

async function check(model, choice, expected, installed = false) {
	const home = await mkdtemp(join(tmpdir(), "tp-omp-"));
	const prompts = [
		`Reply without tools. Test ${model} ${choice ?? "default"}.`,
		"Continue the same chat without tools.",
	];
	const responseMarker = "CATALOG_ACCEPTED";
	const calls = [];
	const identities = [];
	let currentCatalog = catalog;
	let reads = 0;
	const unexpected = [];
	let discoveryReads = 0;
	const server = createServer(async (req, res) => {
		if (req.headers.authorization !== "Bearer fixture-token") {
			unexpected.push([req.method, req.url.split("?")[0], "no auth"]);
			res.writeHead(401);
			res.end();
			return;
		}
		if (req.method === "GET" && req.url === "/v1/models") {
			reads++;
			res.setHeader("content-type", "application/json");
			res.end(
				JSON.stringify({
					data: [{ id: "bare" }, { ...catalog[0], id: "audio-only", modalities: { input: ["audio"] } }, ...currentCatalog],
				}),
			);
			return;
		}
		// OMP discovers the kind of local OpenAI-compatible host via metadata
		// GETs (e.g. /version). Keep them separate from chargeable model calls.
		if (req.method === "GET") {
			discoveryReads++;
			res.writeHead(404);
			res.end();
			return;
		}
		if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
			unexpected.push([req.method, req.url.split("?")[0], "auth"]);
			res.writeHead(404);
			res.end();
			return;
		}
		let raw = "";
		for await (const chunk of req) raw += chunk;
		const body = JSON.parse(raw);
		const headers = req.headersDistinct;
		identities.push({
			agents: headers["user-agent"],
			keys: sessionHeaders.filter((name) => headers[name]),
			ids: headers["x-tokenplan-session-id"],
		});
		const lastUser = body.messages?.findLast((message) => message.role === "user");
		calls.push({
			model: body.model,
			userRequest: JSON.stringify(lastUser?.content ?? "").includes(prompts[calls.length]),
			history: JSON.stringify(body.messages).includes(responseMarker),
			effort: body.reasoning_effort,
			nested: body.reasoning,
		});
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(
			"data: " +
				JSON.stringify({
					id: "test",
					object: "chat.completion.chunk",
					model: body.model,
					choices: [{ index: 0, delta: { role: "assistant", content: responseMarker }, finish_reason: "stop" }],
				}) +
				"\n\ndata: [DONE]\n\n",
		);
	});
	try {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const env = {
			PATH: process.env.PATH,
			SystemRoot: process.env.SystemRoot,
			TEMP: home,
			TMP: home,
			HOME: home,
			USERPROFILE: home,
			LOCALAPPDATA: home,
			APPDATA: home,
			XDG_CONFIG_HOME: home,
			XDG_DATA_HOME: home,
			PI_CODING_AGENT_DIR: join(home, "agent"),
			TOKENPLAN_BASE_URL: "http://127.0.0.1:" + server.address().port + "/v1",
			TOKENPLAN_API_KEY: "fixture-token",
			NO_PROXY: "127.0.0.1",
			OMP_SKIP_VERSION_CHECK: "1",
			PI_AUTO_QA: "false",
		};
		async function run(args) {
			const cmd = spawn("omp", args, {
				cwd: home,
				timeout: 40000,
				windowsHide: true,
				env,
				stdio: ["ignore", "pipe", "pipe"],
			});
			let stdout = "";
			let stderr = "";
			cmd.stdout.on("data", (v) => (stdout += v));
			cmd.stderr.on("data", (v) => (stderr += v));
			const [exit] = await once(cmd, "close");
			assert.equal(exit, 0, stderr.replaceAll("fixture-token", "[masked]").slice(-800));
			return stdout;
		}
		if (installed) {
			// A local package exercises OMP's real plugin registry without a remote install.
			const pkg = join(home, "package");
			await mkdir(join(pkg, "dist"), { recursive: true });
			await copyFile(extension, join(pkg, "dist", "extension.js"));
			await copyFile(resolve(import.meta.dirname, "../package.json"), join(pkg, "package.json"));
			await run(["plugin", "install", "./package"]);
		}
		const runChat = async (texts, resume = false) => {
			const stdout = await run([
				"--offline",
				"--no-lsp",
				"--tools=",
				"--allow-home",
				...(installed ? [] : ["--no-session", "-e", extension]),
				"--model",
				"tokenplan/" + model,
				...(choice ? ["--thinking", choice] : []),
				...(resume ? ["--continue"] : []),
				"-p",
				...texts,
			]);
			assert.ok(stdout.includes(responseMarker), "the host did not render the reply");
		};
		await runChat(prompts);
		const history = [false, true];
		if (installed) {
			prompts.push("Continue after restarting the client.");
			await runChat([prompts.at(-1)], true);
			prompts.push("Start a separate conversation.");
			await runChat([prompts.at(-1)]);
			history.push(true, false);
		}
		assert.deepEqual(unexpected, []);
		assert.ok(reads > 0, "fresh catalog was not fetched");
		assert.deepEqual(
			calls,
			history.map((hasHistory) => ({
				model,
				userRequest: true,
				history: hasHistory,
				effort: expected,
				nested: undefined,
			})),
		);
		for (const { agents, keys, ids } of identities) {
			assert.deepEqual(agents, [`omp/${version}`]);
			assert.deepEqual(keys, ["x-tokenplan-session-id"]);
			assert.equal(ids?.length, 1);
			assert.match(ids[0], /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i);
			assert.notEqual(ids[0], "00000000-0000-0000-0000-000000000000");
		}
		for (const [i, { ids }] of identities.entries()) {
			if (history[i]) {
				assert.equal(ids[0], identities[i - 1].ids[0], "session UUID changed during a chat");
			} else {
				assert.ok(!sessions.has(ids[0]), "new chat reused the previous session UUID");
				sessions.add(ids[0]);
			}
		}
		if (installed) {
			for (const [effort, initial, explicit] of [
				[["high", "max"], "high"],
				[["high", "max"], "max"],
				[["low", "high", "max"], "high", "low"],
				[["low", "high", "max"], "low"],
				[["low", "high", "max"], "high", "low"],
			]) {
				const policy = { supported: true, effort, default_effort: initial };
				currentCatalog = catalog.map((row) => row.id !== model ? row : {
					...row, capabilities: { reasoning: policy },
				});
				const gets = reads;
				prompts.push("Reply after the catalog changed to " + effort.join(",") + " default " + initial);
				const id = await checkRestart(home, env, model, policy, prompts.at(-1), responseMarker, explicit);
				assert.ok(!sessions.has(id));
				sessions.add(id);
				assert.deepEqual(identities.at(-1), { agents: [`omp/${version}`], keys: ["x-tokenplan-session-id"], ids: [id] });
				assert.ok(reads > gets, "no provider catalog request after restart");
				assert.equal(calls.length, prompts.length);
				assert.deepEqual(calls.at(-1), { model, userRequest: true, history: false, effort: explicit ?? initial, nested: undefined });
				console.log("OK restart", effort.join(","), "default", initial, "sent", calls.at(-1).effort);
			}
			console.log("OK local install, session resume, distinct new chat and native User-Agent omp/" + version);
		}
		console.log(
			"OK",
			model,
			choice ?? "default",
			"=>",
			expected ?? "omitted",
			"POST",
			calls.length,
			"catalog GET",
			reads,
			"other GET",
			discoveryReads,
		);
	} finally {
		server.close();
		server.closeAllConnections();
		await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
	}
}

for (const [model, levels] of models) {
	await check(model, undefined, levels[0], model === models[0][0]);
	for (const effort of levels) {
		await check(model, effort === "none" ? "off" : effort, effort);
	}
}
console.log("Verified X-Tokenplan-Session-ID for", sessions.size, "different conversations");
