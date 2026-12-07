import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { laneFor, readSerialLanes, serialLanesPath } from "./shared.ts";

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
