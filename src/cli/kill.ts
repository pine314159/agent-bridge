import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { DaemonLifecycle, getProcessCommand, isProcessAlive } from "../daemon-lifecycle";
import { parseSlotArg, resolveInstanceContext } from "../instance-context";
import { StateDirResolver } from "../state-dir";
import { collectSlotStates, type SlotState } from "./slots";

interface KillOptions {
  allWorkspaces: boolean;
  restArgs: string[];
  slot: string;
}

export async function runKill(args: string[] = []) {
  const options = parseKillOptions(args);

  if (options.allWorkspaces) {
    const stateRoot = new StateDirResolver(process.env.AGENTBRIDGE_STATE_DIR).rootDir;
    const stopped = await killSlotsAcrossWorkspaces(options.slot, stateRoot);
    if (stopped === 0) {
      console.log(`\nNo running AgentBridge daemon or managed Codex TUI found for slot ${options.slot} in any workspace.`);
    }
    return;
  }

  const context = await resolveInstanceContext({ args: options.restArgs, env: process.env });

  console.log(`AgentBridge Kill — stopping daemon and managed Codex TUI for slot ${context.slot}\n`);

  const killed = await killOneSlot({
    stateDir: context.stateDir,
    controlPort: context.controlPort,
    daemonEnv: context.env,
    log: (msg) => console.log(`  ${msg}`),
  });

  if (killed) {
    console.log("\nAgentBridge stopped.");
    console.log(`Please restart Claude Code (\`agentbridge claude --slot ${context.slot}\`), switch to a new conversation, or run \`/resume\` to fully disconnect.`);
  } else {
    console.log("\nNo running AgentBridge daemon or managed Codex TUI found.");
    console.log("Stale state files cleaned up (if any).");

    const matchingSlots = await collectSlotStates({
      stateRoot: context.stateDir.rootDir,
      includeStopped: false,
    });
    if (matchingSlots.some((slot) => slot.slot === context.slot)) {
      console.log(`\nSlot ${context.slot} is running in another workspace/hash. Run:`);
      console.log(`  abg kill --slot ${context.slot} --all`);
    }
  }
}

function parseKillOptions(args: string[]): KillOptions {
  const restArgs: string[] = [];
  let allWorkspaces = false;

  for (const arg of args) {
    if (arg === "--all" || arg === "-a") {
      allWorkspaces = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      printKillHelp();
      process.exit(0);
    }
    restArgs.push(arg);
  }

  const parsed = parseSlotArg(restArgs);
  return { allWorkspaces, restArgs, slot: parsed.slot };
}

function printKillHelp() {
  console.log(`
Usage:
  agentbridge kill [--slot <name>] [--all]
  abg kill [--slot <name>] [--all]

Options:
  --slot <name>  Select AgentBridge slot (default: default)
  --all, -a      Stop matching slot across all workspace hashes
`.trim());
}

async function killSlotsAcrossWorkspaces(slot: string, stateRoot: string): Promise<number> {
  console.log(`AgentBridge Kill — stopping slot ${slot} across all workspaces\n`);

  const matchingSlots = (await collectSlotStates({ stateRoot, includeStopped: false }))
    .filter((state) => state.slot === slot);
  if (matchingSlots.length === 0) {
    return 0;
  }

  let stopped = 0;
  for (const state of matchingSlots) {
    console.log(`Workspace ${state.workspaceHash}, slot ${state.slot}:`);
    const stateDir = new StateDirResolver(stateRoot, { workspaceHash: state.workspaceHash, slot: state.slot });
    restoreDiscoveredPidFiles(stateDir, state);
    const killed = await killOneSlot({
      stateDir,
      controlPort: state.controlPort ?? 0,
      log: (msg) => console.log(`  ${msg}`),
    });
    if (killed) stopped += 1;
    console.log("");
  }

  if (stopped > 0) {
    console.log(`AgentBridge stopped ${stopped} slot instance${stopped === 1 ? "" : "s"}.`);
  }
  return stopped;
}

function restoreDiscoveredPidFiles(stateDir: StateDirResolver, state: SlotState) {
  stateDir.ensure();
  if (state.daemonPid !== null) {
    try {
      writeFileSync(stateDir.pidFile, `${state.daemonPid}\n`, "utf-8");
    } catch {}
  }
  if (state.tuiPid !== null) {
    try {
      writeFileSync(stateDir.tuiPidFile, `${state.tuiPid}\n`, "utf-8");
    } catch {}
  }
}

async function killOneSlot(options: {
  stateDir: StateDirResolver;
  controlPort: number;
  daemonEnv?: NodeJS.ProcessEnv;
  log: (msg: string) => void;
}): Promise<boolean> {
  const lifecycle = new DaemonLifecycle({
    stateDir: options.stateDir,
    controlPort: options.controlPort,
    daemonEnv: options.daemonEnv,
    log: options.log,
  });

  // Mark the daemon as intentionally stopped before terminating the process.
  // This closes the reconnect race where the frontend sees the disconnect
  // before the sentinel is written and relaunches the daemon.
  lifecycle.markKilled();
  const tuiKilled = await killManagedCodexTui(options.stateDir, options.log);
  const killed = await lifecycle.kill();
  return killed || tuiKilled;
}

async function killManagedCodexTui(
  stateDir: StateDirResolver,
  log: (msg: string) => void,
  gracefulTimeoutMs = 3000,
): Promise<boolean> {
  const pid = readTuiPid(stateDir);
  if (!pid) {
    log("No Codex TUI pid file found");
    removeTuiPidFile(stateDir);
    return false;
  }

  if (!isProcessAlive(pid)) {
    log(`Codex TUI pid ${pid} is not alive, cleaning up stale pid file`);
    removeTuiPidFile(stateDir);
    return false;
  }

  if (!isManagedCodexTuiProcess(pid)) {
    log(`Pid ${pid} is alive but is NOT a managed AgentBridge Codex TUI — refusing to kill. Cleaning up stale pid file.`);
    removeTuiPidFile(stateDir);
    return false;
  }

  log(`Sending SIGTERM to Codex TUI pid ${pid}`);
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    removeTuiPidFile(stateDir);
    return false;
  }

  const deadline = Date.now() + gracefulTimeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      log(`Codex TUI pid ${pid} stopped gracefully`);
      removeTuiPidFile(stateDir);
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  log(`Codex TUI pid ${pid} did not stop gracefully, sending SIGKILL`);
  try {
    process.kill(pid, "SIGKILL");
  } catch {}

  removeTuiPidFile(stateDir);
  return true;
}

function readTuiPid(stateDir: StateDirResolver): number | null {
  try {
    const raw = readFileSync(stateDir.tuiPidFile, "utf-8").trim();
    if (!raw) return null;
    const pid = Number.parseInt(raw, 10);
    return Number.isFinite(pid) ? pid : null;
  } catch {
    return null;
  }
}

function removeTuiPidFile(stateDir: StateDirResolver) {
  try {
    unlinkSync(stateDir.tuiPidFile);
  } catch {}
}

function isManagedCodexTuiProcess(pid: number): boolean {
  const cmd = getProcessCommand(pid);
  return (
    cmd.includes("codex")
    && cmd.includes("--enable")
    && cmd.includes("tui_app_server")
    && cmd.includes("--remote")
  );
}
