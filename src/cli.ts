#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formatSecurityAudit, resolveAuditBridgeSecret, runSecurityAudit } from "./audit.js";
import { createServer } from "./server.js";
import { loadConfig } from "./config.js";
import {
  parseImplementerQuickstartArgs,
  startImplementerQuickstart,
  type ImplementerQuickstartSummary,
} from "./implementer-quickstart.js";
import { startQuickstart, type QuickstartSummary } from "./quickstart.js";
import { doctorTunnel, runTunnel as startTunnel, setupTunnel } from "./tunnel.js";
import { reporelayConfigDir } from "./user-config.js";
import { shutdownHttpServer } from "./server-shutdown.js";

type Command = "serve" | "quickstart" | "implementer" | "audit" | "doctor" | "tunnel" | "help" | "version";
const SUPPORTED_NODE_MAJOR = 22;
const SUPPORTED_NODE_MIN_MINOR = 19;
const SUPPORTED_NODE_MAX_MAJOR = 27;

async function main(argv: string[]): Promise<void> {
  assertSupportedNode();
  const [rawCommand, ...args] = argv;
  const command = normalizeCommand(rawCommand);
  switch (command) {
    case "serve":
      await serve();
      return;
    case "quickstart":
      await runQuickstart(args);
      return;
    case "implementer":
      await runImplementer(args);
      return;
    case "audit":
      await runAudit(args);
      return;
    case "doctor":
      runDoctor();
      return;
    case "tunnel":
      await runTunnelCommand(args);
      return;
    case "help":
      printHelp();
      return;
    case "version":
      printVersion();
      return;
  }
}

function normalizeCommand(command: string | undefined): Command {
  if (!command || command === "serve" || command === "start") return "serve";
  if (command === "quickstart" || command === "implementer" || command === "audit" || command === "doctor" || command === "tunnel") return command;
  if (command === "help" || command === "--help" || command === "-h") return "help";
  if (command === "version" || command === "--version" || command === "-v") return "version";
  throw new Error(`Unknown command: ${command}`);
}

function assertSupportedNode(): void {
  const [major, minor] = process.versions.node.split(".").map(Number);
  const supported = major > SUPPORTED_NODE_MAJOR && major < SUPPORTED_NODE_MAX_MAJOR
    || major === SUPPORTED_NODE_MAJOR && minor >= SUPPORTED_NODE_MIN_MINOR;
  if (!supported) throw new Error(`RepoRelay requires Node.js >=22.19 and <27; found ${process.version}.`);
}

interface QuickstartArgs {
  repositoryRoot: string;
  port: number;
  secretFile?: string;
  appendAgentInstructions: boolean;
  handoffWrites: boolean;
}

interface AuditArgs {
  repositoryRoot: string;
  json: boolean;
  secretFile?: string;
  handoffWrites?: boolean;
}

interface TunnelSetupArgs {
  tunnelId?: string;
  tunnelClientPath?: string;
  port?: number;
  noOpen?: boolean;
  replaceTunnel?: boolean;
  replaceRuntimeKey?: boolean;
  interactive: boolean;
}

interface TunnelDoctorArgs {
  verbose: boolean;
  tunnelClientPath?: string;
}

function parseQuickstartArgs(args: string[]): QuickstartArgs {
  const positional: string[] = [];
  const parsed: QuickstartArgs = { repositoryRoot: process.cwd(), port: 7676, appendAgentInstructions: false, handoffWrites: true };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--port") {
      const value = args[++index];
      const port = Number(value);
      if (!value || !Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("--port expects a port between 1 and 65535.");
      parsed.port = port;
    } else if (arg === "--secret-file") {
      const value = args[++index];
      if (!value) throw new Error("--secret-file expects a file path.");
      parsed.secretFile = value;
    } else if (arg === "--append-agent-instructions") parsed.appendAgentInstructions = true;
    else if (arg === "--no-handoff-writes") parsed.handoffWrites = false;
    else if (arg?.startsWith("-")) throw new Error(`Unknown quickstart option: ${arg}`);
    else if (arg) positional.push(arg);
  }
  if (positional.length > 1) throw new Error("Usage: reporelay quickstart [repository-root] [--port <port>] [--secret-file <path>] [--append-agent-instructions] [--no-handoff-writes]");
  if (positional[0]) parsed.repositoryRoot = positional[0];
  return parsed;
}

async function runQuickstart(args: string[]): Promise<void> {
  const parsed = parseQuickstartArgs(args);
  const runtime = await startQuickstart({
    repositoryRoot: resolve(parsed.repositoryRoot),
    port: parsed.port,
    secretFile: parsed.secretFile,
    appendAgentInstructions: parsed.appendAgentInstructions,
    handoffWrites: parsed.handoffWrites,
  });
  printQuickstartSummary(runtime.summary);
  await waitForSignals(runtime.stop, "quickstart");
}

async function runImplementer(args: string[]): Promise<void> {
  const parsed = parseImplementerQuickstartArgs(args);
  const runtime = await startImplementerQuickstart(parsed);
  printImplementerSummary(runtime.summary);
  await waitForSignals(runtime.stop, "implementer");
}

function parseAuditArgs(args: string[]): AuditArgs {
  const positional: string[] = [];
  const parsed: AuditArgs = { repositoryRoot: "", json: false };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--json") parsed.json = true;
    else if (arg === "--no-handoff-writes") parsed.handoffWrites = false;
    else if (arg === "--secret-file") {
      const value = args[++index];
      if (!value) throw new Error("--secret-file expects a file path.");
      parsed.secretFile = value;
    } else if (arg?.startsWith("-")) throw new Error(`Unknown audit option: ${arg}`);
    else if (arg) positional.push(arg);
  }
  if (positional.length !== 1) throw new Error("Usage: reporelay audit <repository-root> [--json] [--secret-file <path>]");
  parsed.repositoryRoot = positional[0] as string;
  return parsed;
}

async function runAudit(args: string[]): Promise<void> {
  const parsed = parseAuditArgs(args);
  const secret = await resolveAuditBridgeSecret({ secretFile: parsed.secretFile });
  const report = await runSecurityAudit({
    repositoryRoot: parsed.repositoryRoot,
    bridgeSecret: secret.secret,
    bridgeSecretError: secret.error,
    handoffWrites: parsed.handoffWrites,
  });
  if (parsed.json) console.log(JSON.stringify(report));
  else console.log(formatSecurityAudit(report));
  if (!report.passed) process.exitCode = 1;
}

async function runTunnelCommand(args: string[]): Promise<void> {
  const [subcommand, ...subcommandArgs] = args;
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    printTunnelHelp();
    return;
  }
  if (subcommandArgs.includes("--help") || subcommandArgs.includes("-h")) {
    printTunnelHelp();
    return;
  }
  if (subcommand === "setup") {
    const parsed = parseTunnelSetupArgs(subcommandArgs);
    const result = await setupTunnel(parsed);
    if (!result.doctorPassed) process.exitCode = 1;
    return;
  }
  if (subcommand === "doctor") {
    const parsed = parseTunnelDoctorArgs(subcommandArgs);
    const passed = await doctorTunnel(parsed);
    if (!passed) process.exitCode = 1;
    return;
  }
  if (subcommand === "run") {
    if (subcommandArgs.length > 0) throw new Error("Usage: reporelay tunnel run");
    const exitCode = await startTunnel();
    if (exitCode !== 0) process.exitCode = exitCode;
    return;
  }
  throw new Error(`Unknown tunnel command: ${subcommand}`);
}

function parseTunnelSetupArgs(args: string[]): TunnelSetupArgs {
  const parsed: TunnelSetupArgs = { interactive: true };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--tunnel-id") {
      const value = args[++index];
      if (!value) throw new Error("--tunnel-id expects a tunnel ID.");
      parsed.tunnelId = value;
    } else if (arg === "--tunnel-client-path") {
      const value = args[++index];
      if (!value) throw new Error("--tunnel-client-path expects an executable path.");
      parsed.tunnelClientPath = value;
    } else if (arg === "--port") {
      const value = args[++index];
      const port = Number(value);
      if (!value || !Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("--port expects a port between 1 and 65535.");
      parsed.port = port;
    } else if (arg === "--no-open") parsed.noOpen = true;
    else if (arg === "--replace-tunnel") parsed.replaceTunnel = true;
    else if (arg === "--replace-runtime-key") parsed.replaceRuntimeKey = true;
    else if (arg === "--non-interactive") parsed.interactive = false;
    else if (arg === "--runtime-api-key" || arg === "--api-key" || arg === "--control-plane.api-key" || /^(?:--runtime-api-key|--api-key|--control-plane\.api-key)=/.test(arg ?? "")) {
      throw new Error("Do not pass runtime API keys on the command line. `reporelay tunnel setup` prompts without echo and stores the key in a protected file.");
    } else if (arg?.startsWith("-")) throw new Error(`Unknown tunnel setup option: ${arg}`);
    else throw new Error("Usage: reporelay tunnel setup [--tunnel-id <id>] [--tunnel-client-path <path>] [--port <port>] [--non-interactive]");
  }
  return parsed;
}

function parseTunnelDoctorArgs(args: string[]): TunnelDoctorArgs {
  const parsed: TunnelDoctorArgs = { verbose: false };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--verbose") parsed.verbose = true;
    else if (arg === "--tunnel-client-path") {
      const value = args[++index];
      if (!value) throw new Error("--tunnel-client-path expects an executable path.");
      parsed.tunnelClientPath = value;
    } else if (arg?.startsWith("-")) throw new Error(`Unknown tunnel doctor option: ${arg}`);
    else throw new Error("Usage: reporelay tunnel doctor [--verbose] [--tunnel-client-path <path>]");
  }
  return parsed;
}

function printQuickstartSummary(summary: QuickstartSummary): void {
  const handoffChanges = [
    ...summary.handoffInit.created.map((path) => `created ${path}`),
    ...summary.handoffInit.preserved.map((path) => `preserved ${path}`),
  ].join(", ");
  console.log("RepoRelay");
  console.log("");
  console.log("Repository");
  console.log(`✓ ${summary.repositoryRoot}`);
  console.log("");
  console.log("Security");
  console.log("✓ Loopback only");
  console.log("✓ Authentication enabled");
  console.log("✓ Repository containment active");
  console.log("");
  console.log("AI permissions");
  console.log("✓ Read");
  console.log("✓ Search");
  console.log(summary.handoffWrites ? "✓ Fixed handoffs" : "— Fixed handoffs disabled");
  console.log("");
  console.log("Blocked");
  console.log("✓ Shell");
  console.log("✓ Git");
  console.log("✓ Processes");
  console.log("✓ Arbitrary writes");
  console.log("");
  console.log("MCP");
  console.log("✓ Bridge running");
  console.log("✓ Security checks passed");
  console.log("✓ Tool surface verified");
  console.log("");
  console.log("Ready.");
  console.log("");
  console.log(`Local MCP: ${summary.localMcpUrl}`);
  console.log(`Health check: ${new URL("/healthz", summary.localMcpUrl).toString()}`);
  console.log(`Bridge secret file: ${summary.bridgeSecretFile}`);
  console.log(`Managed tunnel endpoint: ${summary.localMcpUrl} (tunnel setup/doctor/run follow this port)`);
  if (handoffChanges) console.log(`Handoff files: ${handoffChanges}`);
  if (summary.handoffInit.agentsBackupPath) console.log(`AGENTS.md backup: ${summary.handoffInit.agentsBackupPath}`);
  console.log("Next: connect ChatGPT Web through an OpenAI Secure MCP Tunnel.");
  console.log("Guide: https://github.com/Lukie-81/RepoRelay#quick-setup");
  console.log("Press Ctrl+C to stop.");
}

function printImplementerSummary(summary: ImplementerQuickstartSummary): void {
  console.log("RepoRelay — controlled implementer profile");
  console.log("");
  console.log("Repository");
  console.log(`✓ ${summary.repositoryRoot}`);
  console.log("");
  console.log("Capabilities");
  console.log("✓ Read and search");
  console.log("✓ Guarded UTF-8 source edits with SHA-256 preconditions");
  console.log("✓ Read-only Git status and diff");
  console.log("✓ Targeted pytest without shell interpolation");
  console.log("");
  console.log("Still blocked");
  console.log("✓ Delete");
  console.log("✓ Git commit/push/reset/checkout and arbitrary Git commands");
  console.log("✓ Arbitrary shell and process commands");
  console.log("✓ .git, .ai-handoff, agent-instruction, credential, and GitHub workflow edits");
  console.log("");
  console.log("Warning");
  console.log("! run_pytest executes repository test code with the local RepoRelay user's authority.");
  console.log("");
  console.log(`Python: ${summary.pythonExecutable}`);
  console.log(`Tools: ${summary.tools.join(", ")}`);
  console.log(`Local MCP: ${summary.localMcpUrl}`);
  console.log(`Bridge secret file: ${summary.bridgeSecretFile}`);
  console.log("The managed tunnel endpoint now follows this implementer port.");
  console.log("Press Ctrl+C to stop.");
}

async function serve(): Promise<void> {
  const running = createServer(loadConfig());
  const httpServer = running.app.listen(running.config.port, running.config.host, () => {
    console.log(`reporelay listening on http://${running.config.host}:${running.config.port}/mcp`);
    console.log(`reporelay health check: http://${running.config.host}:${running.config.port}/healthz`);
    console.log(`approved repository: ${running.config.bridgeWorkspaceRoot}`);
    console.log(`handoff writes: ${running.config.handoffWritesEnabled ? "enabled" : "disabled"}`);
    console.log(`public base url: ${running.config.publicBaseUrl}`);
    console.log("authentication: X-RepoRelay-Bridge-Secret required");
  });
  await waitForSignals(() => shutdownHttpServer(httpServer, running.close), "server");
}

async function waitForSignals(stop: () => Promise<void>, label: string): Promise<void> {
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    void stop().then(() => process.exit(0)).catch((error) => {
      console.error(`reporelay ${label} shutdown failed`, error);
      process.exit(1);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  await new Promise<void>(() => {});
}

function runDoctor(): void {
  console.log(`Config directory: ${reporelayConfigDir()}`);
  console.log(`Node: ${process.version}`);
  console.log(`Platform: ${process.platform} ${process.arch}`);
  try {
    const config = loadConfig();
    console.log("Configuration: valid");
    console.log(`Approved repository: ${config.bridgeWorkspaceRoot}`);
    console.log(`Local MCP URL: http://${config.host}:${config.port}/mcp`);
    console.log(`Public MCP URL: ${new URL("/mcp", config.publicBaseUrl).toString()}`);
    console.log(`Allowed hosts: ${config.allowedHosts.join(", ")}`);
    console.log(`Handoff writes: ${config.handoffWritesEnabled ? "enabled" : "disabled"}`);
    console.log("Bridge authentication: enabled");
    console.log("OAuth routes: absent");
  } catch (error) {
    console.log(`Configuration: invalid (${error instanceof Error ? error.message : String(error)})`);
    process.exitCode = 1;
  }
  console.log("Docs: https://github.com/Lukie-81/RepoRelay#readme");
}

function printHelp(): void {
  console.log([
    "RepoRelay",
    "",
    "A local-first MCP bridge for constrained review of one approved repository.",
    "",
    "Usage:",
    "  reporelay serve           Start the authenticated loopback review bridge",
    "  reporelay quickstart     Initialize handoff files and self-test the review bridge",
    "  reporelay implementer    Start the explicit controlled-edit profile",
    "  reporelay audit <repo>   Verify repository, bridge, MCP surface, and containment",
    "  reporelay doctor         Show configuration and security status",
    "  reporelay tunnel setup  Configure the OpenAI Secure MCP Tunnel once",
    "  reporelay tunnel doctor Check tunnel credentials, reachability, and auth",
    "  reporelay tunnel run    Run tunnel-client in the foreground",
    "  reporelay help           Show this help",
    "  reporelay version        Print the installed version",
    "  reporelay --version      Print the installed version",
    "",
    "Quickstart options:",
    "  [repository-root]        Approved repository (defaults to the current directory)",
    "  --port <port>            Loopback port (default: 7676); the managed tunnel follows this port",
    "  --secret-file <path>     Bridge secret file",
    "  --append-agent-instructions",
    "  --no-handoff-writes      Optional inspection-only mode: expose the four read-only tools only",
    "",
    "Implementer options:",
    "  [repository-root]        Approved Git repository (defaults to the current directory)",
    "  --port <port>            Loopback port (default: 7677); the managed tunnel follows this port",
    "  --secret-file <path>     Bridge secret file",
    "  --python <executable>    Python executable used only for python -m pytest",
    "",
    "Audit options:",
    "  --json                   Emit stable machine-readable audit results",
    "  --secret-file <path>     Protected bridge secret file (optional after quickstart)",
    "  --no-handoff-writes      Verify the four-tool read-only surface",
    "",
    "Tunnel setup:",
    "  --tunnel-id <id>        OpenAI tunnel ID (optional when prompted)",
    "  --tunnel-client-path    Advanced override: use a custom tunnel-client executable",
    "  --port <port>           Local MCP endpoint port (default: 7676)",
    "  --no-open               Do not open the OpenAI Platform pages in a browser",
    "  --replace-tunnel        Prompt for a new tunnel ID",
    "  --replace-runtime-key   Prompt for a new runtime API key",
    "  --non-interactive       Reuse existing protected credentials only",
    "",
    "Tunnel doctor:",
    "  --verbose               Show redacted diagnostics",
    "",
    "The default review bridge never exposes shell, process, Git, patch, artifact, worktree, skill, subagent, or unrestricted write tools.",
    "The implementer profile is separate and opt-in; it adds guarded file edits, read-only Git status/diff, and targeted pytest only.",
    "",
    "Docs: https://github.com/Lukie-81/RepoRelay#readme",
  ].join("\n"));
}

function printTunnelHelp(): void {
  console.log([
    "RepoRelay tunnel",
    "",
    "  reporelay tunnel setup   Save the tunnel ID, protected runtime key, and profile",
    "  reporelay tunnel doctor  Run tunnel-client doctor --profile reporelay --explain",
    "  reporelay tunnel run     Run the configured profile in the foreground",
    "",
    "The setup command never accepts a runtime API key as an argument.",
  ].join("\n"));
}

function printVersion(): void {
  const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: unknown };
  if (typeof packageJson.version !== "string") throw new Error("Unable to read RepoRelay package version.");
  console.log(packageJson.version);
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
