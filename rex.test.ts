import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { promisify } from "node:util";
import { killRun, launchRun, readMetadata, writeMetadata, type RunMetadata } from "./shared.ts";

interface RecordedCall {
	args: string[];
	input?: Record<string, unknown>;
}

let root: string;
let savedEnv: NodeJS.ProcessEnv;
let blocks: Record<string, { window_id: string; exited?: boolean }>;

beforeEach(() => {
	savedEnv = { ...process.env };
	root = mkdtempSync(join(tmpdir(), "subagent-rex-test-"));
	process.env.PI_CODING_AGENT_DIR = root;
	process.env.REX_BLOCK = "parent";
	process.env.REX_BIN_PATH = join(root, "rex");
	process.env.REX_TEST_ROOT = root;
	blocks = { parent: { window_id: "parent-window" } };
	writeFileSync(join(root, "calls.jsonl"), "");
	writeFileSync(process.env.REX_BIN_PATH, `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const root = process.env.REX_TEST_ROOT;
const args = process.argv.slice(2);
const stdin = args.includes("-") ? fs.readFileSync(0, "utf8") : "";
const input = stdin.trim() ? JSON.parse(stdin) : undefined;
fs.appendFileSync(path.join(root, "calls.jsonl"), JSON.stringify({ args, input }) + "\\n");
const blocks = JSON.parse(fs.readFileSync(path.join(root, "blocks.json"), "utf8"));
const emit = value => console.log(JSON.stringify(value));
if (args[0] === "block" && args[1] === "inspect") {
  const block = blocks[args[4]];
  if (!block) process.exit(1);
  emit({ block });
} else if (args[0] === "block" && args[1] === "call") {
  const block = blocks[args[5]];
  if (!block) process.exit(1);
  emit(block.exited ? { last_exit: { exit_code: 0 } } : { child: { pid: 123 } });
} else if (args[0] === "do") {
  const id = "child-" + input.label;
  const layerId = "layer-" + input.label;
  const current = JSON.parse(fs.readFileSync(path.join(root, "blocks.json"), "utf8"));
  current[id] = { window_id: input.window_id };
  fs.writeFileSync(path.join(root, "blocks.json"), JSON.stringify(current));
  emit({ layer_id: layerId, block_ids: [id], revision: 1 });
} else if (args[0] !== "block" || args[1] !== "close") {
  process.exit(1);
}
`, { mode: 0o700 });
});

afterEach(() => {
	for (const key of Object.keys(process.env)) {
		if (!(key in savedEnv)) delete process.env[key];
	}
	Object.assign(process.env, savedEnv);
	rmSync(root, { recursive: true, force: true });
});

function run(handle: string, overrides: Partial<RunMetadata> = {}): RunMetadata {
	const runDir = join(root, "subagents", handle);
	const metadata: RunMetadata = {
		version: 1, handle, parentSessionId: "pi-parent", backend: "rex",
		rex: { sessionId: "rex-session" }, runDir, sessionFile: join(runDir, "session.jsonl"),
		cwd: root, provider: "test", model: "test", thinking: "low", state: "starting",
		hasStarted: false, createdAt: "2026-10-27T00:00:00Z", updatedAt: "2026-10-27T00:00:00Z",
		...overrides,
	};
	writeMetadata(metadata);
	return metadata;
}

function launch(metadata: RunMetadata): RecordedCall {
	writeFileSync(join(root, "blocks.json"), JSON.stringify(blocks));
	launchRun(metadata, ["Task: test"]);
	return calls().findLast(call => call.args[0] === "do")!;
}

/** Launch in a separate process, as concurrent `subagent spawn` commands do. */
async function launchElsewhere(metadata: RunMetadata): Promise<void> {
	const script = join(root, "launch.mjs");
	writeFileSync(script, `import { launchRun, readMetadata } from ${JSON.stringify(new URL("./shared.ts", import.meta.url).href)};
launchRun(readMetadata(process.argv[2]), ["Task: test"]);
`);
	await promisify(execFile)(process.execPath, [script, metadata.runDir]);
}

function calls(): RecordedCall[] {
	return readFileSync(join(root, "calls.jsonl"), "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line) as RecordedCall);
}

function option(args: string[], name: string): string {
	return args[args.indexOf(name) + 1];
}

test("child opens in a minimized floating pane in the parent's window, preserving focus and launch arguments", () => {
	const metadata = run("first", { name: "Reviewer" });
	const call = launch(metadata);
	const script = option(call.args, "-e");
	assert.equal(option(call.args, "-s"), "rex-session");
	assert.equal(option(call.args, "--args"), "-");
	assert.ok(call.args.includes("--json"));
	assert.match(script, /rex\.session\.new_layer/);
	assert.match(script, /focus\s*=\s*false/);
	assert.match(script, /rex\.session\.set_layer_state/);
	assert.match(script, /state\s*=\s*"minimized"/);
	assert.equal(call.input?.window_id, "parent-window");
	assert.deepEqual(call.input?.bounds, [0.1, 0.1, 0.8, 0.8]);
	assert.equal(call.input?.label, "Reviewer");
	assert.equal(call.input?.cwd, root);
	assert.equal((call.input?.command as string[]).at(-1), "Task: test");
	assert.deepEqual(readMetadata(metadata.runDir)?.rex, {
		sessionId: "rex-session",
		parentBlockId: "parent",
		blockId: "child-Reviewer",
		windowId: "parent-window",
		layerId: "layer-Reviewer",
	});
});

test("concurrent spawns each open their own floating pane in the parent's window", async () => {
	writeFileSync(join(root, "blocks.json"), JSON.stringify(blocks));
	await Promise.all([launchElsewhere(run("one")), launchElsewhere(run("two"))]);
	const launches = calls().filter(call => call.args[0] === "do");
	assert.equal(launches.length, 2);
	assert.deepEqual(
		launches.map(call => call.input?.label).sort(),
		["one", "two"],
	);
	for (const call of launches) {
		assert.equal(call.input?.window_id, "parent-window");
	}
	assert.ok(calls().every(call => call.args[0] !== "split"));
});

test("resume anchors to the current parent block instead of stale placement", () => {
	process.env.REX_BLOCK = "resumed-parent";
	blocks["resumed-parent"] = { window_id: "resumed-window" };
	const metadata = run("resumed", { rex: { sessionId: "rex-session", parentBlockId: "parent", windowId: "parent-window" } });
	const call = launch(metadata);
	assert.equal(call.input?.window_id, "resumed-window");
	assert.equal(readMetadata(metadata.runDir)?.rex?.parentBlockId, "resumed-parent");
	assert.equal(readMetadata(metadata.runDir)?.rex?.windowId, "resumed-window");
});

test("missing parent fails instead of creating a floating layer or window", () => {
	delete blocks.parent;
	assert.throws(() => launch(run("orphan")), /parent Rex block is no longer available/);
	assert.ok(calls().every(call => call.args[0] !== "do" && call.args[0] !== "split" && call.args[0] !== "window"));
});

test("stopping a child closes only its block", () => {
	const metadata = run("first");
	launch(metadata);
	killRun(readMetadata(metadata.runDir)!);
	assert.deepEqual(calls().at(-1)?.args, ["block", "close", "-s", "rex-session", "child-first"]);
	assert.ok(calls().every(call => call.args[0] !== "window"));
});
