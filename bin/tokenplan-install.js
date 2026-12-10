#!/usr/bin/env node

/**
 * tokenplan-install — one-shot setup for the omp-tokenplan-plugin.
 *
 *   tokenplan-install --token <api-key>
 *
 * What it does, in order:
 *   1. `omp plugin install github:stgmt/omp-tokenplan-plugin` (idempotent —
 *      skips this step when the plugin is already installed).
 *   2. Validates the token against GET <gateway>/models BEFORE persisting
 *      anything: a bad key is rejected, never stored. The gateway is
 *      TOKENPLAN_BASE_URL, production https://tokenplan.aipomogator.ru/v1
 *      when it is unset — the same address the extension uses.
 *   3. Persists the key as the plugin's `apiKey` setting via
 *      `omp plugin config set omp-tokenplan-plugin apiKey <token>`.
 *
 * Designed to be run via `bunx github:stgmt/omp-tokenplan-plugin --token <key>`
 * (no prior install needed). Requires `omp` on PATH and bun or node 20+.
 * Bun's fetch honors HTTP(S)_PROXY; node's undici does not — run via bunx on
 * proxied networks.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const PLUGIN_SPEC = "github:stgmt/omp-tokenplan-plugin";
const PLUGIN_NAME = "omp-tokenplan-plugin";
// Same rule as resolveBaseUrl in src/model.ts — keep the two in sync.
const BASE_URL = process.env.TOKENPLAN_BASE_URL?.trim().replace(/\/+$/, "") || "https://tokenplan.aipomogator.ru/v1";
const API_BASE = process.env.TOKENPLAN_OMP_API_URL?.trim().replace(/\/+$/, "") || BASE_URL.replace(/\/v1$/, "");
let OMP_BIN = "omp";

function ompCandidates() {
	const candidates = ["omp"];
	const localAppData = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
	if (process.platform === "win32") {
		candidates.push(join(localAppData, "omp", "omp.exe"));
	} else {
		candidates.push(join(homedir(), ".local", "bin", "omp"));
	}
	if (process.env.PI_INSTALL_DIR) candidates.push(join(process.env.PI_INSTALL_DIR, "omp"));
	return [...new Set(candidates)];
}

function findOmp() {
	for (const candidate of ompCandidates()) {
		const result = spawnSync(candidate, ["--version"], { stdio: "ignore", windowsHide: true });
		if (!result.error && result.status === 0) return candidate;
	}
	return undefined;
}

function ensureOmp() {
	const existing = findOmp();
	if (existing) {
		OMP_BIN = existing;
		return;
	}
	console.log("tokenplan-install: Oh My Pi not found; running the official installer …");
	const install =
		process.platform === "win32"
			? spawnSync(
					"powershell",
					["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://omp.sh/install.ps1 | iex"],
					{ stdio: "inherit", windowsHide: true },
				)
			: spawnSync("sh", ["-c", "curl -fsSL https://omp.sh/install.sh | sh"], { stdio: "inherit" });
	if (install.error || install.status !== 0) {
		fail("could not install Oh My Pi — install it from https://omp.sh and rerun");
	}
	const installed = findOmp();
	if (!installed) {
		fail("Oh My Pi installed but not found in PATH; open a new terminal and rerun");
	}
	OMP_BIN = installed;
}

function fail(message, code = 1) {
	console.error(`tokenplan-install: ${message}`);
	process.exit(code);
}

function usage() {
	console.log("Usage: tokenplan-install [--token <api-key>]");
	console.log("       bunx github:stgmt/omp-tokenplan-plugin");
	console.log("Without --token, opens the Tokenplan device login and stores the issued key.");
}

function parseToken(argv) {
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--token") {
			const value = argv[i + 1];
			if (!value || value.startsWith("-")) fail("missing value after --token");
			return value.trim();
		}
		if (arg.startsWith("--token=")) return arg.slice("--token=".length).trim();
	}
	return undefined;
}

function run(cmd, args) {
	// No shell — ever. shell:true on Windows joins argv through cmd.exe
	// unescaped, so a token containing & | ^ % would be truncated or worse.
	// omp resolves as omp.exe via PATH/PATHEXT and a missing binary reports
	// ENOENT on every platform.
	const res = spawnSync(cmd, args, {
		stdio: "inherit",
		env: process.env,
	});
	if (res.error) {
		if (res.error.code === "ENOENT") return null;
		fail(`failed to spawn ${cmd}: ${res.error.message}`);
	}
	return res;
}

function omp(args, whatFailed) {
	const res = run(OMP_BIN, args);
	if (!res) fail("`omp` is not on PATH — install Oh My Pi first");
	if (res.status !== 0) fail(`${whatFailed} (omp exited ${res.status})`);
}

function pluginInstalled() {
	// Same candidates the extension resolves (profile/PI_CONFIG_DIR/XDG) —
	// keep in sync with src/settings.ts globalLockCandidates.
	const profile = (process.env.OMP_PROFILE ?? process.env.PI_PROFILE ?? "").trim();
	const configDir = (process.env.PI_CONFIG_DIR ?? ".omp").trim() || ".omp";
	const profileParts = profile ? ["profiles", profile] : [];
	const candidates = [join(homedir(), configDir, ...profileParts, "plugins", "omp-plugins.lock.json")];
	if ((process.platform === "linux" || process.platform === "darwin") && process.env.XDG_DATA_HOME) {
		candidates.unshift(join(process.env.XDG_DATA_HOME, "omp", ...profileParts, "plugins", "omp-plugins.lock.json"));
	}
	for (const lock of candidates) {
		try {
			if (!existsSync(lock)) continue;
			const doc = JSON.parse(readFileSync(lock, "utf-8"));
			if (doc?.plugins?.[PLUGIN_NAME]) return true;
		} catch {
			// unreadable/corrupt lock — try the next candidate
		}
	}
	return false;
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function openBrowser(url) {
	const command = process.platform === "win32" ? "cmd" : process.platform === "darwin" ? "open" : "xdg-open";
	const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
	try {
		const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
		child.unref();
	} catch {
		// The URL is printed below; browser launch is best-effort.
	}
}

async function postJSON(path, body) {
	let response;
	try {
		response = await fetch(`${API_BASE}${path}`, {
			method: "POST",
			headers: { Accept: "application/json", "Content-Type": "application/json" },
			body: JSON.stringify(body ?? {}),
			signal: AbortSignal.timeout(15_000),
		});
	} catch (err) {
		fail(`cannot reach ${API_BASE} — check network/proxy (${err.message})`);
	}
	let doc = null;
	try {
		doc = await response.json();
	} catch {
		// Keep the status; never echo a response body that may contain a secret.
	}
	return { response, doc };
}

async function loginWithDeviceFlow() {
	const start = await postJSON("/api/auth/device/start", {
		device_label: `OMP · ${process.platform} · ${hostname()}`,
	});
	if (!start.response.ok || !start.doc?.device_code || !start.doc?.user_code) {
		fail(`device login start failed (HTTP ${start.response.status})`);
	}
	const url = new URL(start.doc.verification_url);
	url.searchParams.set("user_code", start.doc.user_code);
	console.log(`tokenplan-install: open ${url.toString()} and confirm the login`);
	if (process.env.TOKENPLAN_NO_BROWSER !== "1") openBrowser(url.toString());

	let interval = Math.max(1, Number(start.doc.interval) || 5) * 1000;
	const deadline = Date.now() + Math.max(1, Number(start.doc.expires_in) || 600) * 1000;
	while (Date.now() < deadline) {
		await sleep(interval);
		const poll = await postJSON("/api/auth/device/token", { device_code: start.doc.device_code });
		if (poll.response.ok && poll.doc?.api_key) return poll.doc.api_key;
		const code = poll.doc?.error;
		if (code === "authorization_pending") continue;
		if (code === "slow_down") {
			interval += 5000;
			continue;
		}
		if (code === "expired_token" || code === "access_denied") fail(`device login failed: ${code}`);
		fail(`device login failed (HTTP ${poll.response.status})`);
	}
	fail("device login expired — run install again");
}

function storeCredential(token) {
	const dir = mkdtempSync(join(tmpdir(), "tokenplan-auth-"));
	const file = join(dir, "credential.json");
	try {
		writeFileSync(
			file,
			JSON.stringify({
				version: 1,
				credentials: [{ provider: "tokenplan", credential: { type: "api_key", key: token } }],
			}),
			{ mode: 0o600 },
		);
		omp(["auth", "import", file], "failed to store the device credential");
	} finally {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Temporary file cleanup is best-effort.
		}
	}
}

async function validateToken(token) {
	let res;
	try {
		res = await fetch(`${BASE_URL}/models`, {
			headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
			signal: AbortSignal.timeout(15_000),
		});
	} catch (err) {
		fail(`cannot reach ${BASE_URL} — check network/proxy (${err.message})`);
	}
	if (res.status === 401 || res.status === 403) {
		fail("token rejected by the gateway (401/403) — verify the key and try again");
	}
	if (!res.ok) fail(`gateway returned HTTP ${res.status} for /v1/models`);

	let body;
	try {
		body = await res.json();
	} catch {
		fail("gateway returned a non-JSON response for /v1/models");
	}
	const data = body?.data;
	if (!Array.isArray(data) || data.length === 0) {
		fail("gateway returned an empty model list — refusing to save an unverifiable key");
	}
	return data;
}

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
	usage();
	process.exit(0);
}

let token = parseToken(argv);

// 1. Install OMP when absent, then install/refresh the plugin.
ensureOmp();
if (pluginInstalled()) {
	console.log(`tokenplan-install: ${PLUGIN_NAME} already installed, skipping install step`);
} else {
	console.log(`tokenplan-install: installing ${PLUGIN_SPEC} …`);
	omp(["plugin", "install", PLUGIN_SPEC], "plugin install failed");
}

// 2. No --token: the same device flow used by /login tokenplan.
if (!token) {
	console.log("tokenplan-install: starting device login …");
	token = await loginWithDeviceFlow();
}

// 3. Validate the key against the live gateway before persisting it.
console.log("tokenplan-install: validating token against /v1/models …");
const models = await validateToken(token);
console.log(`tokenplan-install: gateway OK, ${models.length} model(s) in catalog`);

// 4. Store the credential in OMP's auth store, the same place oauth.login
//    persists it. This makes both inference and `omp usage` see the account.
storeCredential(token);

console.log("");
console.log("tokenplan-install: done. In an OMP session type /model and pick a tokenplan model.");
