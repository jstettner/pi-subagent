import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createSerialServer } from "./serial-server.ts";
import { laneFor, readConfiguredSerialLanes, readSerialLanes, serialLanesPath } from "./shared.ts";

let root: string;
let savedAgentDir: string | undefined;

beforeEach(() => {
	savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	root = mkdtempSync(join(tmpdir(), "subagent-serial-test-"));
	process.env.PI_CODING_AGENT_DIR = root;
});

afterEach(() => {
	if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	rmSync(root, { recursive: true, force: true });
});

function writeLanes(content: unknown): void {
	const file = serialLanesPath();
	mkdirSync(join(root, "serial-subagents"), { recursive: true });
	writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
}

test("defaults to a single-slot ollama lane when lanes.json is absent", () => {
	assert.deepEqual(laneFor("ollama", "llama3:latest"), ["ollama", { slots: 1, reserved: 0 }]);
	assert.equal(laneFor("llama-local", "some-model"), undefined);
	assert.equal(laneFor("anthropic", "claude-sonnet"), undefined);
});

test("matches exact model id, then untagged model name, then provider", () => {
	writeLanes({
		"my-model": { slots: 8, reserved: 1 },
		"my-model:small": { slots: 2, reserved: 0 },
		"llama-local": { slots: 4, reserved: 1 },
	});

	assert.deepEqual(laneFor("ollama", "my-model:small"), ["my-model:small", { slots: 2, reserved: 0 }]);
	assert.deepEqual(laneFor("ollama", "my-model:latest"), ["my-model", { slots: 8, reserved: 1 }]);
	assert.deepEqual(laneFor("remote-host", "my-model:latest"), ["my-model", { slots: 8, reserved: 1 }]);
	assert.deepEqual(laneFor("llama-local", "other-model"), ["llama-local", { slots: 4, reserved: 1 }]);
	assert.deepEqual(laneFor("ollama", "other-model:latest"), ["ollama", { slots: 1, reserved: 0 }]);
});

test("supports optional reserved, number shorthand, overrides, and null removal", () => {
	writeLanes({
		ollama: null,
		"local-a": { slots: 6 },
		"local-b": 3,
	});

	assert.equal(laneFor("ollama", "anything"), undefined);
	assert.deepEqual(laneFor("local-a", "m"), ["local-a", { slots: 6, reserved: 0 }]);
	assert.deepEqual(laneFor("local-b", "m"), ["local-b", { slots: 3, reserved: 0 }]);

	writeLanes({ ollama: { slots: 4, reserved: 1 } });
	assert.deepEqual(laneFor("ollama", "m"), ["ollama", { slots: 4, reserved: 1 }]);
});

test("clamps reserved and ignores invalid entries or malformed JSON", () => {
	writeLanes({
		clamped: { slots: 2, reserved: 5 },
		negativeReserved: { slots: 3, reserved: -2 },
		zeroSlots: { slots: 0, reserved: 0 },
		badType: "not-a-lane",
		badReserved: { slots: 4, reserved: "one" },
	});

	const lanes = readSerialLanes();
	assert.deepEqual(lanes.get("clamped"), { slots: 2, reserved: 1 });
	assert.deepEqual(lanes.get("negativeReserved"), { slots: 3, reserved: 0 });
	assert.equal(lanes.has("zeroSlots"), false);
	assert.equal(lanes.has("badType"), false);
	assert.equal(lanes.has("badReserved"), false);

	writeLanes("{not valid json");
	assert.deepEqual(laneFor("ollama", "m"), ["ollama", { slots: 1, reserved: 0 }]);
	assert.equal(laneFor("clamped", "m"), undefined);
});

async function withServer(fn: (baseUrl: string) => Promise<void>): Promise<void> {
	const server = createSerialServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	try {
		await fn(`http://127.0.0.1:${port}`);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

async function postJson(url: string, body: object): Promise<Record<string, unknown>> {
	const res = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	assert.equal(res.status, 200);
	return (await res.json()) as Record<string, unknown>;
}

test("serial server prefers host lanes.json over stale client shape and applies live edits", async () => {
	writeLanes({ "qwen4-35b-a3b": { slots: 3, reserved: 1 } });

	await withServer(async (baseUrl) => {
		const acquire = (holder: string, shape = { slots: 3, reserved: 1 }) =>
			postJson(`${baseUrl}/acquire`, { lane: "qwen4-35b-a3b", ...shape, holder, child: true });

		assert.deepEqual(await acquire("c1"), { held: 0 });
		assert.deepEqual(await acquire("c2"), { held: 1 });
		assert.deepEqual(await acquire("c3"), { ahead: 1 });

		// Host drops reserved to 0: even though c3 still sends stale reserved: 1, it gets slot 2.
		writeLanes({ "qwen4-35b-a3b": { slots: 3, reserved: 0 } });
		assert.deepEqual(await acquire("c3", { slots: 3, reserved: 1 }), { held: 2 });

		const status = (await (await fetch(`${baseUrl}/status`)).json()) as {
			lanes: Record<string, { slots: (string | null)[]; reserved: number }>;
		};
		assert.equal(status.lanes["qwen4-35b-a3b"].reserved, 0);
		assert.deepEqual(status.lanes["qwen4-35b-a3b"].slots, ["c1", "c2", "c3"]);
	});
});

test("serial server falls back to client shape when host lanes.json omits the lane", async () => {
	assert.equal(readConfiguredSerialLanes().size, 0);

	await withServer(async (baseUrl) => {
		const acquire = (holder: string) =>
			postJson(`${baseUrl}/acquire`, { lane: "ollama", slots: 2, reserved: 0, holder, child: true });

		assert.deepEqual(await acquire("c1"), { held: 0 });
		assert.deepEqual(await acquire("c2"), { held: 1 });
		assert.deepEqual(await acquire("c3"), { ahead: 1 });
	});
});

test("serial server drops a holder from its previous lane when it switches lanes", async () => {
	await withServer(async (baseUrl) => {
		assert.deepEqual(
			await postJson(`${baseUrl}/acquire`, { lane: "lane-a", slots: 1, reserved: 0, holder: "c1", child: true }),
			{ held: 0 },
		);
		assert.deepEqual(
			await postJson(`${baseUrl}/acquire`, { lane: "lane-a", slots: 1, reserved: 0, holder: "c2", child: true }),
			{ ahead: 1 },
		);
		// c2 moves to lane-b; its stale ticket in lane-a should be removed.
		assert.deepEqual(
			await postJson(`${baseUrl}/acquire`, { lane: "lane-b", slots: 1, reserved: 0, holder: "c2", child: true }),
			{ held: 0 },
		);

		const status = (await (await fetch(`${baseUrl}/status`)).json()) as {
			lanes: Record<string, { line: string[] }>;
		};
		assert.deepEqual(status.lanes["lane-a"].line, ["c1"]);
		assert.deepEqual(status.lanes["lane-b"].line, ["c2"]);
	});
});
