import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isProcessAlive } from "../daemon-lifecycle";
import { normalizeWorkspaceKey, resolveSlotNamespaceHash, resolveWorkspace } from "../instance-context";
import { StateDirResolver } from "../state-dir";

interface SlotsOptions {
  allWorkspaces: boolean;
  includeStopped: boolean;
  json: boolean;
}

export interface SlotState {
  workspaceHash: string;
  slot: string;
  daemonPid: number | null;
  daemonAlive: boolean;
  tuiPid: number | null;
  tuiAlive: boolean;
  ready: boolean | null;
  tuiConnected: boolean | null;
  threadId: string | null;
  proxyUrl: string | null;
  controlPort: number | null;
  appPort: number | null;
  stateDir: string;
}

interface DaemonStatusJson {
  bridgeReady?: unknown;
  tuiConnected?: unknown;
  threadId?: unknown;
  proxyUrl?: unknown;
  controlPort?: unknown;
  appPort?: unknown;
  pid?: unknown;
}

export async function runSlots(args: string[] = []) {
  const options = parseSlotsArgs(args);
  const stateRoot = new StateDirResolver(process.env.AGENTBRIDGE_STATE_DIR).rootDir;
  const workspaceKey = normalizeWorkspaceKey(resolveWorkspace(process.cwd()));
  const currentWorkspaceHash = resolveSlotNamespaceHash();
  const slots = await collectSlotStates({
    stateRoot,
    workspaceHash: options.allWorkspaces ? undefined : currentWorkspaceHash,
    includeStopped: options.includeStopped,
  });

  if (options.json) {
    console.log(JSON.stringify({ workspaceKey, workspaceHash: currentWorkspaceHash, slots }, null, 2));
    return;
  }

  printSlots(slots, {
    allWorkspaces: options.allWorkspaces,
    currentWorkspaceHash,
    includeStopped: options.includeStopped,
    workspaceKey,
  });
}

export async function collectSlotStates(options: {
  stateRoot: string;
  workspaceHash?: string;
  includeStopped?: boolean;
  isAlive?: (pid: number) => boolean;
}): Promise<SlotState[]> {
  const instancesDir = join(options.stateRoot, "instances");
  if (!existsSync(instancesDir)) {
    return [];
  }

  const isAlive = options.isAlive ?? isProcessAlive;
  const rows: SlotState[] = [];
  const workspaceDirs = readDirs(instancesDir)
    .filter((entry) => !options.workspaceHash || entry === options.workspaceHash);

  for (const workspaceHash of workspaceDirs) {
    const workspaceDir = join(instancesDir, workspaceHash);
    for (const slot of readDirs(workspaceDir)) {
      const slotDir = new StateDirResolver(options.stateRoot, { workspaceHash, slot });
      const status = readJson<DaemonStatusJson>(slotDir.statusFile);
      const ports = readJson<Record<string, unknown>>(slotDir.portsFile);
      const controlPort = numberOrNull(status?.controlPort) ?? numberOrNull(ports?.controlPort);
      const mergedStatus = status;
      const daemonPid = readPid(slotDir.pidFile) ?? numberOrNull(mergedStatus?.pid);
      const tuiPid = readPid(slotDir.tuiPidFile);
      const daemonAlive = daemonPid !== null && isAlive(daemonPid);
      const tuiAlive = tuiPid !== null && isAlive(tuiPid);

      if (!options.includeStopped && !daemonAlive && !tuiAlive) {
        continue;
      }

      rows.push({
        workspaceHash,
        slot,
        daemonPid,
        daemonAlive,
        tuiPid,
        tuiAlive,
        ready: booleanOrNull(mergedStatus?.bridgeReady),
        tuiConnected: booleanOrNull(mergedStatus?.tuiConnected),
        threadId: stringOrNull(mergedStatus?.threadId),
        proxyUrl: stringOrNull(mergedStatus?.proxyUrl) ?? proxyUrlFromPorts(ports),
        controlPort: numberOrNull(mergedStatus?.controlPort) ?? controlPort,
        appPort: numberOrNull(mergedStatus?.appPort) ?? numberOrNull(ports?.appPort),
        stateDir: slotDir.dir,
      });
    }
  }

  return rows.sort((a, b) => `${a.workspaceHash}/${a.slot}`.localeCompare(`${b.workspaceHash}/${b.slot}`));
}

function parseSlotsArgs(args: string[]): SlotsOptions {
  const options: SlotsOptions = { allWorkspaces: false, includeStopped: false, json: false };
  for (const arg of args) {
    switch (arg) {
      case "--all":
      case "-a":
        options.allWorkspaces = true;
        break;
      case "--stale":
        options.includeStopped = true;
        break;
      case "--json":
        options.json = true;
        break;
      case "--help":
      case "-h":
        printSlotsHelp();
        process.exit(0);
      default:
        throw new Error(`Unknown slots option: ${arg}`);
    }
  }
  return options;
}

function printSlots(slots: SlotState[], context: {
  allWorkspaces: boolean;
  currentWorkspaceHash: string;
  includeStopped: boolean;
  workspaceKey: string;
}) {
  console.log("AgentBridge Slots");
  console.log(context.allWorkspaces
    ? "Scope: all workspaces"
    : `Scope: slot namespace (${context.currentWorkspaceHash})`);
  if (!context.allWorkspaces) {
    console.log(`Current directory workspace: ${context.workspaceKey}`);
  }
  if (context.includeStopped) {
    console.log("Including stopped/stale state directories");
  }
  console.log("");

  if (slots.length === 0) {
    console.log(context.includeStopped ? "No slot state found." : "No running slots found.");
    return;
  }

  const includeWorkspace = context.allWorkspaces;
  const rows = slots.map((slot) => ({
    workspace: slot.workspaceHash,
    slot: slot.slot,
    daemon: formatAlive(slot.daemonAlive, slot.daemonPid),
    tui: formatAlive(slot.tuiAlive, slot.tuiPid),
    ready: formatNullableBool(slot.ready),
    connected: formatNullableBool(slot.tuiConnected),
    proxy: slot.proxyUrl ?? "-",
  }));
  const columns = includeWorkspace
    ? ["workspace", "slot", "daemon", "tui", "ready", "connected", "proxy"]
    : ["slot", "daemon", "tui", "ready", "connected", "proxy"];
  printTable(rows, columns);

  console.log("");
  console.log("Use a slot:");
  for (const slot of slots.filter((row) => row.daemonAlive || row.tuiAlive)) {
    console.log(`  abg codex --slot ${slot.slot}`);
  }
  if (context.allWorkspaces) {
    console.log("");
    console.log("Stop slots shown above:");
    for (const slot of slots.filter((row) => row.daemonAlive || row.tuiAlive)) {
      console.log(`  abg kill --slot ${slot.slot} --all`);
    }
  }
}

function printTable(rows: Record<string, string>[], columns: string[]) {
  const widths = Object.fromEntries(columns.map((column) => [
    column,
    Math.max(column.length, ...rows.map((row) => row[column].length)),
  ]));
  console.log(columns.map((column) => column.padEnd(widths[column])).join("  "));
  console.log(columns.map((column) => "-".repeat(widths[column])).join("  "));
  for (const row of rows) {
    console.log(columns.map((column) => row[column].padEnd(widths[column])).join("  "));
  }
}

function printSlotsHelp() {
  console.log(`
Usage:
  agentbridge slots [options]
  abg slots [options]

Options:
  --all, -a   Show slots from all workspaces
  --stale     Include stopped or stale state directories
  --json      Print machine-readable JSON
`.trim());
}

function readDirs(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function readPid(path: string): number | null {
  try {
    const pid = Number.parseInt(readFileSync(path, "utf-8").trim(), 10);
    return Number.isFinite(pid) ? pid : null;
  } catch {
    return null;
  }
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as T;
  } catch {
    return null;
  }
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function booleanOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function proxyUrlFromPorts(ports: Record<string, unknown> | null): string | null {
  const proxyPort = numberOrNull(ports?.proxyPort);
  return proxyPort ? `ws://127.0.0.1:${proxyPort}` : null;
}

function formatAlive(alive: boolean, pid: number | null): string {
  if (!pid) return "no";
  return alive ? `yes:${pid}` : `stale:${pid}`;
}

function formatNullableBool(value: boolean | null): string {
  if (value === null) return "-";
  return value ? "yes" : "no";
}