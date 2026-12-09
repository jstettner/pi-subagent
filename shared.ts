import { spawnSync } from "node:child_process";
import {
	accessSync,
	constants,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
	findPaneBySession,
	getPane,
	HERDR_TAB_LABEL,
	herdr,
	insideHerdr,
	shellQuote,
	splitDirection,
	tryHerdr,
} from "./herdr.ts";
import { blockIsRunning, insideRex, rex, tryRex } from "./rex.ts";

export type RunState = "starting" | "busy" | "idle" | "exited" | "error";

export type RunBackend = "tmux" | "herdr" | "rex";

export interface HerdrPlacement {
	/** Pane currently hosting the child; updated when the pane is moved or restored. */
	paneId?: string;
	tabId?: string;
	workspaceId?: string;
	/** Workspace of the spawning parent, where the shared subagents tab lives. */
	parentWorkspaceId?: string;
	/** Linked git worktree the child runs in, opened as its own herdr workspace. */
	worktree?: { branch: string; path?: string; repoCwd: string };
}

export interface RexPlacement {
	/** Rex session of the spawning parent; the child's block lives there. */
	sessionId: string;
	/** Parent block whose window hosts this run. */
	parentBlockId?: string;
	blockId?: string;
	windowId?: string;
	layerId?: string;
}

export interface RunMetadata {
	version: 1;
	handle: string;
	name?: string;
	parentSessionId?: string;
	parentSessionFile?: string;
	childSessionId?: string;
	/** Absent on runs created before herdr support, which always used tmux. */
	backend?: RunBackend;
	tmuxSession?: string;
	herdr?: HerdrPlacement;
	rex?: RexPlacement;
	runDir: string;
	sessionFile: string;
	cwd: string;
	provider: string;
	model: string;
	thinking: string;
	/** Extra pi CLI flags (tools, isolation) reused when the run is relaunched. */
	launchArgs?: string[];
	/** Set by the parent when it stops the child on quit or session switch; the child is relaunched on resume. */
	suspended?: boolean;
	state: RunState;
	hasStarted: boolean;
	createdAt: string;
	updatedAt: string;
	error?: string;
}

export interface InboxMessage {
	message: string;
	delivery: "auto" | "followUp";
}

interface SessionEntry {
	type: string;
	id: string;
	parentId: string | null;
	message?: unknown;
}

interface AssistantMessage {
	role: "assistant";
	content?: unknown;
	stopReason?: string;
	errorMessage?: string;
}

interface AssistantEntry extends SessionEntry {
	type: "message";
	message: AssistantMessage;
}

export function getAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

/** Serial mode's lock and flag (see serial.ts); here so the CLI can read the flag without loading Pi. */
export function getSerialDir(): string {
	return join(getAgentDir(), "serial-subagents");
}

export function serialEnabled(): boolean {
	return existsSync(join(getSerialDir(), "enabled"));
}

/**
 * A local model's locks: `slots` in all, as many as its server has KV cache slots, of which `reserved` only parents
 * take, so a parent never waits for one of its children's whole tasks to end.
 */
export interface SerialLane {
	readonly slots: number;
	readonly reserved: number;
}

const DEFAULT_SERIAL_LANES: ReadonlyArray<readonly [string, SerialLane]> = [
	["ollama", { slots: 1, reserved: 0 }],
];

export function serialLanesPath(): string {
	return join(getSerialDir(), "lanes.json");
}

function parseSerialLane(value: unknown): SerialLane | undefined {
	if (typeof value === "number") {
		if (!Number.isFinite(value) || Math.floor(value) < 1) return undefined;
		return { slots: Math.floor(value), reserved: 0 };
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const raw = value as Record<string, unknown>;
	if (typeof raw.slots !== "number" || !Number.isFinite(raw.slots) || Math.floor(raw.slots) < 1) return undefined;
	const slots = Math.floor(raw.slots);
	const rawReserved = raw.reserved === undefined ? 0 : raw.reserved;
	if (typeof rawReserved !== "number" || !Number.isFinite(rawReserved)) return undefined;
	const reserved = Math.min(slots - 1, Math.max(0, Math.floor(rawReserved)));
	return { slots, reserved };
}

function readSerialLanesFile(): Map<string, SerialLane | null> {
	const entries = new Map<string, SerialLane | null>();
	const file = serialLanesPath();
	if (!existsSync(file)) return entries;
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return entries;
		for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
			if (value === null) {
				entries.set(key, null);
				continue;
			}
			const lane = parseSerialLane(value);
			if (lane) entries.set(key, lane);
		}
	} catch {
		// Keep defaults if the file is unreadable or mid-edit.
	}
	return entries;
}

/** Valid lane entries explicitly present in `~/.pi/agent/serial-subagents/lanes.json`, without defaults. */
export function readConfiguredSerialLanes(): Map<string, SerialLane> {
	const lanes = new Map<string, SerialLane>();
	for (const [key, value] of readSerialLanesFile()) {
		if (value !== null) lanes.set(key, value);
	}
	return lanes;
}

/**
 * Serial mode's lanes: keyed by model (exact id or with Ollama's `:tag` dropped) for a model with slots of its own,
 * or by provider. Defaults to `ollama` with one lock; `~/.pi/agent/serial-subagents/lanes.json` merges on top, and
 * a `null` entry removes a default. Re-read on each lookup so edits apply without restarting running sessions.
 */
export function readSerialLanes(): Map<string, SerialLane> {
	const lanes = new Map<string, SerialLane>(DEFAULT_SERIAL_LANES);
	for (const [key, value] of readSerialLanesFile()) {
		if (value === null) lanes.delete(key);
		else lanes.set(key, value);
	}
	return lanes;
}

/** The lane a model call waits in, and its id: exact model id, then model without `:tag`, then provider. */
export function laneFor(
	provider: string,
	model: string,
	lanes: ReadonlyMap<string, SerialLane> = readSerialLanes(),
): [string, SerialLane] | undefined {
	const exact = lanes.get(model);
	if (exact) return [model, exact];
	const base = model.split(":")[0];
	if (base !== model) {
		const own = lanes.get(base);
		if (own) return [base, own];
	}
	const shared = lanes.get(provider);
	return shared && [provider, shared];
}

/**
 * Extensions children load besides this one, since `--no-extensions` drops every other: one path per line in
 * `~/.pi/agent/subagent-extensions`, `~` for the home directory and relative paths from the agent directory.
 * Blank lines and lines starting with `#` are ignored, and so are paths that don't exist.
 */
export function childExtensionPaths(): string[] {
	const listFile = join(getAgentDir(), "subagent-extensions");
	if (!existsSync(listFile)) return [];
	return readFileSync(listFile, "utf8")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "" && !line.startsWith("#"))
		.map((line) => (line === "~" || line.startsWith("~/") ? join(homedir(), line.slice(1)) : resolve(getAgentDir(), line)))
		.filter((path) => existsSync(path));
}

export function getRunsDir(): string {
	return join(getAgentDir(), "subagents");
}

export function metadataPath(runDir: string): string {
	return join(runDir, "metadata.json");
}

export function inboxDir(runDir: string): string {
	return join(runDir, "inbox");
}

export function isValidRunName(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 64 &&
		value.trim() === value &&
		!/[\u0000-\u001f\u007f]/.test(value)
	);
}

export function runDisplayName(metadata: RunMetadata): string {
	return metadata.name ? `${metadata.name} (${metadata.handle})` : metadata.handle;
}

export function readMetadata(runDir: string): RunMetadata | undefined {
	try {
		const value: unknown = JSON.parse(readFileSync(metadataPath(runDir), "utf8"));
		if (typeof value !== "object" || value === null) return undefined;
		const metadata = value as Partial<RunMetadata>;
		if (
			metadata.version !== 1 ||
			typeof metadata.handle !== "string" ||
			(metadata.name !== undefined && !isValidRunName(metadata.name)) ||
			(metadata.backend === "herdr"
				? typeof metadata.herdr !== "object"
				: metadata.backend === "rex"
					? typeof metadata.rex?.sessionId !== "string"
					: typeof metadata.tmuxSession !== "string") ||
			typeof metadata.sessionFile !== "string" ||
			typeof metadata.runDir !== "string"
		) {
			return undefined;
		}
		return metadata as RunMetadata;
	} catch {
		return undefined;
	}
}

export function writeMetadata(metadata: RunMetadata): void {
	mkdirSync(dirname(metadataPath(metadata.runDir)), { recursive: true, mode: 0o700 });
	const target = metadataPath(metadata.runDir);
	const temporary = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(metadata, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
	renameSync(temporary, target);
}

export function updateMetadata(runDir: string, patch: Partial<RunMetadata>): RunMetadata | undefined {
	const current = readMetadata(runDir);
	if (!current) return undefined;
	const next: RunMetadata = {
		...current,
		...patch,
		version: 1,
		handle: current.handle,
		runDir: current.runDir,
		updatedAt: new Date().toISOString(),
	};
	writeMetadata(next);
	return next;
}

export async function waitForRunShutdown(runDir: string, timeoutMs = 2000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const metadata = readMetadata(runDir);
		if (!metadata || metadata.state === "exited") return;
		await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 50));
	}
}

export function removeRunDir(runDir: string): void {
	rmSync(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

/** A placement lock older than this is abandoned, even if its holder's PID now belongs to another process. */
const PLACEMENT_LOCK_STALE_MS = 30_000;

function processExists(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function placementLockIsStale(lock: string): boolean {
	try {
		const holder = Number.parseInt(readFileSync(lock, "utf8"), 10);
		return (holder > 0 && !processExists(holder)) || Date.now() - statSync(lock).mtimeMs > PLACEMENT_LOCK_STALE_MS;
	} catch {
		// Released between our attempt to take it and this check.
		return false;
	}
}

/**
 * Serialize placement across concurrent spawns. Each spawn splits the newest live sibling it finds, and a sibling
 * only becomes visible once its own placement has recorded its pane or block, so unserialized spawns all see none.
 */
function withPlacementLock<T>(place: () => T): T {
	mkdirSync(getRunsDir(), { recursive: true, mode: 0o700 });
	const lock = join(getRunsDir(), "placement.lock");
	for (;;) {
		try {
			writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		if (placementLockIsStale(lock)) rmSync(lock, { force: true });
		else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
	}
	try {
		return place();
	} finally {
		rmSync(lock, { force: true });
	}
}

export function runBackend(metadata: RunMetadata): RunBackend {
	return metadata.backend ?? "tmux";
}

/** Prefer herdr panes inside herdr, then rex blocks inside rex; `PI_SUBAGENT_BACKEND` forces a backend. */
export function selectBackend(): RunBackend {
	const forced = process.env.PI_SUBAGENT_BACKEND;
	if (forced === "tmux" || forced === "herdr" || forced === "rex") return forced;
	if (insideHerdr()) return "herdr";
	return insideRex() ? "rex" : "tmux";
}

function tmuxSessionExists(session: string | undefined): boolean {
	return !!session && spawnSync("tmux", ["has-session", "-t", session], { stdio: "ignore" }).status === 0;
}

/** Resolve the herdr pane hosting a run, following moves and herdr restores via the pi session file. */
export function resolveHerdrPane(metadata: RunMetadata): string | undefined {
	const paneId = metadata.herdr?.paneId;
	// Herdr keeps a moved pane's old ID as an alias, so a lookup can return a different canonical ID.
	const pane = (paneId ? getPane(paneId) : undefined) ?? findPaneBySession(metadata.sessionFile);
	if (!pane) return undefined;
	if (pane.pane_id === paneId) return paneId;
	updateMetadata(metadata.runDir, {
		herdr: { ...metadata.herdr, paneId: pane.pane_id, tabId: pane.tab_id, workspaceId: pane.workspace_id },
	});
	return pane.pane_id;
}

export function runIsAlive(metadata: RunMetadata): boolean {
	switch (runBackend(metadata)) {
		case "herdr":
			return resolveHerdrPane(metadata) !== undefined;
		case "rex":
			return !!metadata.rex?.blockId && blockIsRunning(metadata.rex.sessionId, metadata.rex.blockId);
		case "tmux":
			return tmuxSessionExists(metadata.tmuxSession);
	}
}

/**
 * Terminate the child process. Herdr closes the pane, and the tab or worktree workspace once it is empty;
 * Rex closes only the child's block, leaving the parent's pane and window intact.
 */
export function killRun(metadata: RunMetadata): void {
	if (runBackend(metadata) === "herdr") {
		const paneId = resolveHerdrPane(metadata);
		if (paneId) tryHerdr(["pane", "close", paneId]);
		return;
	}
	if (runBackend(metadata) === "rex") {
		const placement = metadata.rex;
		if (placement?.blockId) tryRex(["block", "close", "-s", placement.sessionId, placement.blockId]);
		return;
	}
	if (metadata.tmuxSession) spawnSync("tmux", ["kill-session", "-t", metadata.tmuxSession], { stdio: "ignore" });
}

export function attachHint(metadata: RunMetadata): string {
	if (runBackend(metadata) === "herdr") {
		const paneId = readMetadata(metadata.runDir)?.herdr?.paneId ?? metadata.herdr?.paneId;
		return paneId ? `herdr agent focus ${paneId}` : "(herdr pane not started)";
	}
	if (runBackend(metadata) === "rex") {
		const placement = readMetadata(metadata.runDir)?.rex ?? metadata.rex;
		return placement?.blockId
			? `rex focus -s ${placement.sessionId} ${placement.blockId}`
			: "(rex block not started)";
	}
	return `tmux attach -t ${metadata.tmuxSession}`;
}

function piCommand(metadata: RunMetadata, initialArgs: string[]): string[] {
	let launcher = "pi";
	const testLauncher = join(metadata.cwd, "pi-test.sh");
	try {
		accessSync(testLauncher, constants.X_OK);
		launcher = testLauncher;
	} catch {
		// Use the installed pi executable.
	}
	return [
		"env",
		`PI_SUBAGENT_RUN_DIR=${metadata.runDir}`,
		launcher,
		"--session",
		metadata.sessionFile,
		"--provider",
		metadata.provider,
		"--model",
		metadata.model,
		"--thinking",
		metadata.thinking,
		...(metadata.launchArgs ?? []),
		...initialArgs,
	];
}

/** Start the child pi process for a run. `initialArgs` are only passed on first spawn. */
export function launchRun(metadata: RunMetadata, initialArgs: string[] = []): void {
	if (runBackend(metadata) === "herdr") {
		launchHerdrRun(metadata, initialArgs);
		return;
	}
	if (runBackend(metadata) === "rex") {
		launchRexRun(metadata, initialArgs);
		return;
	}
	if (!metadata.tmuxSession) throw new Error(`${metadata.handle} has no tmux session`);
	const result = spawnSync(
		"tmux",
		[
			"new-session",
			"-d",
			"-s",
			metadata.tmuxSession,
			"-x",
			"120",
			"-y",
			"40",
			"-c",
			metadata.cwd,
			"--",
			...piCommand(metadata, initialArgs),
		],
		{ encoding: "utf8" },
	);
	if (result.error) throw new Error(`Failed to run tmux: ${result.error.message}`);
	if (result.status !== 0) throw new Error(result.stderr.trim() || "Failed to create tmux session");
}

interface PaneResult {
	pane_id: string;
	tab_id: string;
	workspace_id: string;
}

/** Open the run's worktree workspace, creating the checkout on first launch. Returns a fresh shell pane in it. */
function placeInWorktree(metadata: RunMetadata, worktree: NonNullable<HerdrPlacement["worktree"]>): PaneResult {
	if (!worktree.path) {
		// Reuse an existing checkout of the branch, e.g. one kept by an earlier stopped run.
		const existing = (
			herdr(["worktree", "list", "--cwd", worktree.repoCwd]).worktrees as { branch?: string; path: string }[]
		).find((candidate) => candidate.branch === worktree.branch || candidate.branch === `refs/heads/${worktree.branch}`);
		if (existing && existsSync(existing.path)) {
			worktree = { ...worktree, path: existing.path };
			updateMetadata(metadata.runDir, { cwd: existing.path, herdr: { ...metadata.herdr, worktree } });
			metadata.cwd = existing.path;
		}
	}
	if (worktree.path && existsSync(worktree.path)) {
		const opened = herdr([
			"worktree",
			"open",
			"--cwd",
			worktree.repoCwd,
			"--path",
			worktree.path,
			"--no-focus",
		]);
		const workspaceId = (opened.workspace as { workspace_id: string }).workspace_id;
		if (!opened.already_open) {
			const pane = (herdr(["pane", "list", "--workspace", workspaceId]).panes as PaneResult[])[0];
			if (pane) return pane;
		}
		const created = herdr(["tab", "create", "--workspace", workspaceId, "--cwd", worktree.path, "--no-focus"]);
		return created.root_pane as PaneResult;
	}
	const args = ["worktree", "create", "--cwd", worktree.repoCwd, "--branch", worktree.branch, "--no-focus"];
	if (metadata.name) args.push("--label", metadata.name);
	const created = herdr(args);
	const path = (created.worktree as { path: string }).path;
	updateMetadata(metadata.runDir, { cwd: path, herdr: { ...metadata.herdr, worktree: { ...worktree, path } } });
	metadata.cwd = path;
	return created.root_pane as PaneResult;
}

/** Split a live sibling's pane in the parent's subagents tab, or open that tab next to the parent. */
function placeInSubagentsTab(metadata: RunMetadata): PaneResult {
	const sibling = listRuns(metadata.parentSessionId)
		.filter(
			(run) =>
				run.handle !== metadata.handle &&
				run.parentSessionId !== undefined &&
				runBackend(run) === "herdr" &&
				!run.herdr?.worktree &&
				run.herdr?.tabId !== undefined,
		)
		.reverse()
		.find((run) => run.herdr?.paneId && getPane(run.herdr.paneId)?.tab_id === run.herdr.tabId);
	const siblingPane = sibling?.herdr?.paneId;
	if (siblingPane) {
		const split = herdr([
			"pane",
			"split",
			siblingPane,
			"--direction",
			splitDirection(siblingPane),
			"--cwd",
			metadata.cwd,
			"--no-focus",
		]);
		return split.pane as PaneResult;
	}
	const args = ["tab", "create", "--label", HERDR_TAB_LABEL, "--cwd", metadata.cwd, "--no-focus"];
	const workspaceId = metadata.herdr?.parentWorkspaceId;
	if (workspaceId) args.push("--workspace", workspaceId);
	return herdr(args).root_pane as PaneResult;
}

function recordHerdrPane(metadata: RunMetadata, pane: PaneResult): PaneResult {
	updateMetadata(metadata.runDir, {
		herdr: {
			...readMetadata(metadata.runDir)?.herdr,
			paneId: pane.pane_id,
			tabId: pane.tab_id,
			workspaceId: pane.workspace_id,
		},
	});
	return pane;
}

function launchHerdrRun(metadata: RunMetadata, initialArgs: string[]): void {
	const worktree = metadata.herdr?.worktree;
	const pane = worktree
		? recordHerdrPane(metadata, placeInWorktree(metadata, worktree))
		: withPlacementLock(() => recordHerdrPane(metadata, placeInSubagentsTab(metadata)));
	tryHerdr(["pane", "rename", pane.pane_id, metadata.name ?? metadata.handle]);

	// The pane runs a shell; a script avoids quoting the prompt through it, and `exec` makes the pane close
	// when pi exits so pane liveness tracks the child process.
	const script = join(metadata.runDir, "launch.sh");
	const command = piCommand(metadata, initialArgs).map(shellQuote).join(" ");
	writeFileSync(script, `cd ${shellQuote(metadata.cwd)} || exit 1\nexec ${command}\n`, { mode: 0o700 });
	try {
		herdr(["pane", "run", pane.pane_id, `exec sh ${shellQuote(script)}`]);
	} catch (error) {
		tryHerdr(["pane", "close", pane.pane_id]);
		throw error;
	}
}

/** The window holding a rex block, or undefined when the block no longer exists. */
function rexBlockWindow(sessionId: string, blockId: string): string | undefined {
	const block = tryRex(["block", "inspect", "-s", sessionId, blockId, "--json"])?.block as
		| { window_id?: string }
		| undefined;
	return block?.window_id;
}

const REX_FLOATING_BOUNDS = [0.1, 0.1, 0.8, 0.8] as const;

/**
 * Create a floating layer and minimize it over one Rex connection so the pane doesn't flash open between calls.
 * Minimizing is best-effort (e.g. Rex refuses to minimize a window's only visible pane).
 */
const REX_NEW_MINIMIZED_LAYER_SCRIPT = [
	"local created, err = rex.session.new_layer({",
	"  window_id = rex.args.window_id,",
	"  bounds = rex.args.bounds,",
	"  focus = false,",
	"  layout = {",
	"    block = {",
	'      flavor = "com.superlogical.terminal.shell",',
	"      label = rex.args.label,",
	"      options = {",
	"        cwd = rex.args.cwd,",
	"        command = rex.args.command,",
	"      },",
	"    },",
	"  },",
	"})",
	"if not created then error(err) end",
	"pcall(rex.session.set_layer_state, {",
	"  layer_id = created.layer_id,",
	'  state = "minimized",',
	"})",
	"return created",
].join("\n");

/**
 * Open each child in its own minimized floating pane in the parent's window without taking focus.
 * Rex passes the command's arguments through unchanged and closes the block and its floating layer
 * when pi exits, so block liveness tracks the child process.
 */
function launchRexRun(metadata: RunMetadata, initialArgs: string[]): void {
	const placement = metadata.rex;
	if (!placement) throw new Error(`${metadata.handle} has no rex placement`);
	const sessionId = placement.sessionId;
	const parentBlockId = process.env.REX_BLOCK || placement.parentBlockId;
	const windowId = parentBlockId ? rexBlockWindow(sessionId, parentBlockId) : undefined;
	if (!parentBlockId || !windowId) throw new Error("The parent Rex block is no longer available");
	const command = piCommand(metadata, initialArgs);
	const label = metadata.name ?? metadata.handle;
	const created = rex(
		["do", "-s", sessionId, "--args", "-", "--json", "-e", REX_NEW_MINIMIZED_LAYER_SCRIPT],
		JSON.stringify({
			window_id: windowId,
			bounds: REX_FLOATING_BOUNDS,
			label,
			cwd: metadata.cwd,
			command,
		}),
	);
	const blockId = Array.isArray(created.block_ids) ? (created.block_ids[0] as string | undefined) : undefined;
	const layerId = typeof created.layer_id === "string" ? created.layer_id : undefined;
	if (!blockId) throw new Error("Rex did not return a block ID for the new floating pane");
	updateMetadata(metadata.runDir, {
		rex: { ...readMetadata(metadata.runDir)?.rex, sessionId, parentBlockId, blockId, windowId, layerId },
	});
}

export function effectiveRunState(metadata: RunMetadata): RunState {
	if (
		(metadata.state === "starting" || metadata.state === "busy" || metadata.state === "idle") &&
		!runIsAlive(metadata)
	) {
		return "exited";
	}
	return metadata.state;
}

export function listRuns(parentSessionId?: string): RunMetadata[] {
	const root = getRunsDir();
	if (!existsSync(root)) return [];
	const runs: RunMetadata[] = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const metadata = readMetadata(join(root, entry.name));
		if (!metadata) continue;
		if (parentSessionId && metadata.parentSessionId !== parentSessionId) continue;
		runs.push(metadata);
	}
	return runs.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

function isSessionEntry(value: unknown): value is SessionEntry {
	if (typeof value !== "object" || value === null) return false;
	const entry = value as Record<string, unknown>;
	return (
		typeof entry.type === "string" &&
		typeof entry.id === "string" &&
		(entry.parentId === null || typeof entry.parentId === "string")
	);
}

function activeBranch(entries: SessionEntry[]): SessionEntry[] {
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	const branch: SessionEntry[] = [];
	const seen = new Set<string>();
	let current = entries.at(-1);
	while (current && !seen.has(current.id)) {
		branch.push(current);
		seen.add(current.id);
		current = current.parentId === null ? undefined : byId.get(current.parentId);
	}
	return branch.reverse();
}

function isAssistantEntry(entry: SessionEntry): entry is AssistantEntry {
	if (entry.type !== "message" || typeof entry.message !== "object" || entry.message === null) return false;
	return (entry.message as Record<string, unknown>).role === "assistant";
}

export function readLatestAssistant(sessionFile: string): AssistantMessage | undefined {
	let content: string;
	try {
		content = readFileSync(sessionFile, "utf8");
	} catch {
		return undefined;
	}
	const entries: SessionEntry[] = [];
	for (const line of content.split("\n")) {
		if (!line.trim()) continue;
		try {
			const value: unknown = JSON.parse(line);
			if (isSessionEntry(value)) entries.push(value);
		} catch {
			// The final JSONL record may still be in the process of being appended.
		}
	}
	return activeBranch(entries).findLast(isAssistantEntry)?.message;
}

export function assistantText(message: AssistantMessage): string {
	if (!Array.isArray(message.content)) return message.errorMessage ?? "(no response text)";
	const parts: string[] = [];
	for (const item of message.content) {
		if (typeof item !== "object" || item === null) continue;
		const block = item as Record<string, unknown>;
		if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
	}
	return parts.join("\n").trim() || message.errorMessage || "(no response text)";
}
