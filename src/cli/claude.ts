import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { MARKETPLACE_NAME, PLUGIN_NAME } from "../cli";
import { DaemonLifecycle } from "../daemon-lifecycle";
import { parseSlotArg, resolveInstanceContext, type InstanceContext } from "../instance-context";

/** Flags that AgentBridge owns and will inject automatically. */
const OWNED_FLAGS = ["--channels", "--dangerously-load-development-channels"];

export async function runClaude(args: string[]) {
  const parsed = parseSlotArg(args);
  // Check for owned flag conflicts
  checkOwnedFlagConflicts(parsed.restArgs, "agentbridge claude", OWNED_FLAGS);

  const workspaceCwd = resolveWorkspaceOverride(parsed.restArgs) ?? process.cwd();
  const context = await resolveInstanceContext({ args, cwd: workspaceCwd, env: process.env });
  const lifecycle = new DaemonLifecycle({
    stateDir: context.stateDir,
    controlPort: context.controlPort,
    daemonEnv: context.env,
    log: (msg) => console.error(`${context.logPrefix} ${msg}`),
  });

  lifecycle.clearKilled();
  if (context.usedLegacyPorts) {
    console.error(`${context.logPrefix} Using legacy default ports for slot default.`);
  }
  printLaunchSummary(context, "Claude");

  // Channel entry format: "server:<mcp-server-name>" for MCP-based channels,
  // or "plugin:<plugin>@<marketplace>" for plugin-based channels.
  // AgentBridge is installed as a plugin, so use the plugin channel format.
  const channelEntry = `plugin:${PLUGIN_NAME}@${MARKETPLACE_NAME}`;

  // Only use --dangerously-load-development-channels for now.
  // --channels checks the approved allowlist (Anthropic-curated) and fails
  // for custom plugins. The dev flag bypasses this per-entry.
  // Once published to the official marketplace, switch to --channels.
  const fullArgs = [
    "--dangerously-load-development-channels", channelEntry,
    ...parsed.restArgs,
  ];

  const child = spawn("claude", fullArgs, {
    cwd: process.cwd(),
    stdio: "inherit",
    env: context.env,
  });

  child.on("exit", (code) => {
    process.exit(code ?? 0);
  });

  child.on("error", (err) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      console.error("Error: claude not found in PATH.");
      console.error("Install Claude Code: npm install -g @anthropic-ai/claude-code");
      process.exit(1);
    }
    console.error(`Error starting Claude Code: ${err.message}`);
    process.exit(1);
  });
}

export function printLaunchSummary(context: InstanceContext, clientName: string) {
  console.log(`${context.logPrefix} ${clientName} terminal ready.`);
  console.log(`${context.logPrefix} slot=${context.slot}`);
  console.log(`${context.logPrefix} control=http://127.0.0.1:${context.controlPort}/healthz`);
  console.log(`${context.logPrefix} proxy=ws://127.0.0.1:${context.proxyPort}`);
  console.log(`${context.logPrefix} app=ws://127.0.0.1:${context.appPort}`);
  console.log("");
}

export function resolveWorkspaceOverride(args: string[]): string | null {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--add-dir") {
      const value = args[index + 1];
      if (value && !value.startsWith("-")) {
        return resolve(value);
      }
      return null;
    }
    if (arg.startsWith("--add-dir=")) {
      const value = arg.slice("--add-dir=".length);
      return value ? resolve(value) : null;
    }
  }
  return null;
}

export function stripWorkspaceOverrideArgs(args: string[]): string[] {
  const stripped: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--add-dir") {
      const value = args[index + 1];
      if (value && !value.startsWith("-")) {
        index += 1;
        continue;
      }
    }
    if (arg.startsWith("--add-dir=")) {
      const value = arg.slice("--add-dir=".length);
      if (value) {
        continue;
      }
    }
    stripped.push(arg);
  }
  return stripped;
}

/**
 * Check if user passed any AgentBridge-owned flags.
 * Hard error if they did — mixed flag state is unpredictable.
 */
export function checkOwnedFlagConflicts(
  args: string[],
  commandName: string,
  ownedFlags: string[],
) {
  for (const flag of ownedFlags) {
    if (args.some((a) => a === flag || a.startsWith(`${flag}=`))) {
      console.error(`Error: "${flag}" is automatically set by ${commandName}.`);
      console.error("");
      console.error("AgentBridge automatically injects these flags:");
      for (const f of ownedFlags) {
        console.error(`  ${f}`);
      }
      console.error("");
      const nativeCmd = commandName.includes("codex") ? "codex" : "claude";
      console.error("If you need full control over these flags, use the native command directly:");
      console.error(`  ${nativeCmd} [your flags here]`);
      process.exit(1);
    }
  }
}
