import { createConnection } from "node:net";
import { resolve } from "node:path";
import type { Server } from "node:http";
import { loadConfig, type ServerConfig } from "./config.js";
import { createImplementerProfile, IMPLEMENTER_TOOL_NAMES } from "./implementer-tools.js";
import {
  buildQuickstartEnv,
  defaultQuickstartSecretFile,
  ensureQuickstartBridgeSecret,
} from "./quickstart.js";
import { createServer } from "./server.js";
import { shutdownHttpServer } from "./server-shutdown.js";
import {
  loopbackMcpUrl,
  updateTunnelConfigLocalMcpUrl,
  writeActiveLocalMcpUrl,
} from "./tunnel-config.js";
import { defaultTunnelConfigFile } from "./user-config.js";

const DEFAULT_IMPLEMENTER_PORT = 7677;

export interface ImplementerQuickstartArgs {
  repositoryRoot: string;
  port: number;
  secretFile?: string;
  pythonExecutable?: string;
}

export interface ImplementerQuickstartSummary {
  repositoryRoot: string;
  localMcpUrl: string;
  bridgeSecretFile: string;
  pythonExecutable: string;
  tools: string[];
}

export interface ImplementerQuickstartRuntime {
  config: ServerConfig;
  summary: ImplementerQuickstartSummary;
  httpServer: Server;
  stop(): Promise<void>;
}

export function parseImplementerQuickstartArgs(args: string[]): ImplementerQuickstartArgs {
  const positional: string[] = [];
  const parsed: ImplementerQuickstartArgs = {
    repositoryRoot: process.cwd(),
    port: DEFAULT_IMPLEMENTER_PORT,
  };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--port") {
      const value = args[++index];
      const port = Number(value);
      if (!value || !Number.isInteger(port) || port < 1 || port > 65_535) {
        throw new Error("--port expects a port between 1 and 65535.");
      }
      parsed.port = port;
    } else if (arg === "--secret-file") {
      const value = args[++index];
      if (!value) throw new Error("--secret-file expects a file path.");
      parsed.secretFile = value;
    } else if (arg === "--python") {
      const value = args[++index];
      if (!value) throw new Error("--python expects a Python executable or command name.");
      parsed.pythonExecutable = value;
    } else if (arg?.startsWith("-")) {
      throw new Error(`Unknown implementer option: ${arg}`);
    } else if (arg) {
      positional.push(arg);
    }
  }
  if (positional.length > 1) {
    throw new Error("Usage: reporelay implementer [repository-root] [--port <port>] [--secret-file <path>] [--python <executable>]");
  }
  if (positional[0]) parsed.repositoryRoot = positional[0];
  return parsed;
}

export async function startImplementerQuickstart(
  input: ImplementerQuickstartArgs,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ImplementerQuickstartRuntime> {
  const repositoryRoot = resolve(input.repositoryRoot);
  const secretFile = input.secretFile ?? defaultQuickstartSecretFile(env);
  const bridgeSecret = await ensureQuickstartBridgeSecret(secretFile);
  const pythonExecutable = input.pythonExecutable?.trim()
    || env.REPORELAY_PYTHON?.trim()
    || (process.platform === "win32" ? "python" : "python3");
  const config = loadConfig(buildQuickstartEnv({
    repositoryRoot,
    port: input.port,
    bridgeSecret,
    handoffWrites: false,
    env,
  }));

  await assertPortAvailable(config.port);
  const localMcpUrl = loopbackMcpUrl(config.port);
  await writeActiveLocalMcpUrl(env, localMcpUrl);
  await updateTunnelConfigLocalMcpUrl(defaultTunnelConfigFile(env), localMcpUrl);

  const running = createServer(config, createImplementerProfile({ pythonExecutable }));
  const httpServer = await new Promise<Server>((resolveListen, rejectListen) => {
    const server = running.app.listen(config.port, config.host, () => resolveListen(server));
    server.once("error", rejectListen);
  }).catch(async (error) => {
    await running.close();
    throw error;
  });

  let stopped = false;
  return {
    config,
    httpServer,
    summary: {
      repositoryRoot: config.bridgeWorkspaceRoot,
      localMcpUrl,
      bridgeSecretFile: secretFile,
      pythonExecutable,
      tools: [
        "open_workspace",
        "list_files",
        "read_file",
        "search_files",
        ...IMPLEMENTER_TOOL_NAMES,
      ],
    },
    stop: async () => {
      if (stopped) return;
      stopped = true;
      await shutdownHttpServer(httpServer, running.close);
    },
  };
}

async function assertPortAvailable(port: number): Promise<void> {
  await new Promise<void>((resolveCheck, rejectCheck) => {
    const socket = createConnection({ port, host: "127.0.0.1" });
    const settleFree = () => {
      socket.destroy();
      resolveCheck();
    };
    socket.once("connect", () => {
      socket.destroy();
      rejectCheck(new Error(`Port ${port} is already in use. Stop the listener or choose another implementer port.`));
    });
    socket.once("error", settleFree);
    socket.setTimeout(1_000, settleFree);
  });
}
