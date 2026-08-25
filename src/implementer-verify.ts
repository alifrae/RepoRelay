import { spawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

const MAX_CAPTURE_CHARACTERS = 512 * 1024;
const DEFAULT_TIMEOUT_SECONDS = 120;
const MAX_TIMEOUT_SECONDS = 600;
const MAX_TARGETS = 20;
const SENSITIVE_ENV_NAME = /(?:TOKEN|SECRET|PASSWORD|PASSWD|API[_-]?KEY|CREDENTIAL|PRIVATE[_-]?KEY)/i;
const BLOCKED_PYTHON_ENV = new Set([
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "PYTHONINSPECT",
  "PYTHONBREAKPOINT",
  "PYTEST_ADDOPTS",
  "PYTEST_PLUGINS",
]);

export interface PytestRunOptions {
  targets: string[];
  keyword?: string;
  quiet?: boolean;
  maxFailures?: number;
  timeoutSeconds?: number;
  pythonExecutable?: string;
}

export interface VerificationResult {
  exitCode: number;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

export async function runTargetedPytest(workspaceRoot: string, options: PytestRunOptions): Promise<VerificationResult> {
  const targets = await validateTargets(workspaceRoot, options.targets);
  const maxFailures = options.maxFailures ?? 1;
  if (!Number.isInteger(maxFailures) || maxFailures < 1 || maxFailures > 20) {
    throw new Error("maxFailures must be an integer between 1 and 20.");
  }
  const timeoutSeconds = options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > MAX_TIMEOUT_SECONDS) {
    throw new Error(`timeoutSeconds must be an integer between 1 and ${MAX_TIMEOUT_SECONDS}.`);
  }
  if (options.keyword !== undefined && options.keyword.length > 200) {
    throw new Error("pytest keyword expression exceeds 200 characters.");
  }

  const pythonExecutable = options.pythonExecutable?.trim()
    || process.env.REPORELAY_PYTHON?.trim()
    || (process.platform === "win32" ? "python" : "python3");
  const args = ["-m", "pytest", ...targets, `--maxfail=${maxFailures}`];
  if (options.quiet ?? true) args.push("-q");
  if (options.keyword) args.push("-k", options.keyword);

  return await runProcess(pythonExecutable, args, workspaceRoot, timeoutSeconds * 1_000);
}

export async function validateTargets(workspaceRoot: string, targets: readonly string[]): Promise<string[]> {
  if (targets.length < 1 || targets.length > MAX_TARGETS) {
    throw new Error(`run_pytest requires between 1 and ${MAX_TARGETS} explicit targets.`);
  }

  const canonicalRoot = await realpath(resolve(workspaceRoot));
  const validated: string[] = [];
  for (const target of targets) {
    if (!target.trim() || target.startsWith("-") || isAbsolute(target)) {
      throw new Error(`Invalid pytest target: ${target}`);
    }
    const [pathPart, ...nodeParts] = target.split("::");
    if (!pathPart || pathPart.split(/[\\/]+/).some((segment) => segment === "..")) {
      throw new Error(`Invalid pytest target: ${target}`);
    }
    const candidate = resolve(canonicalRoot, pathPart);
    if (!isPathInside(candidate, canonicalRoot)) throw new Error(`Pytest target is outside the workspace: ${target}`);

    const stats = await lstat(candidate).catch(() => undefined);
    if (!stats || stats.isSymbolicLink() || (!stats.isFile() && !stats.isDirectory())) {
      throw new Error(`Pytest target must resolve to an existing regular file or directory: ${target}`);
    }
    const canonicalTarget = await realpath(candidate);
    if (!isPathInside(canonicalTarget, canonicalRoot)) throw new Error(`Pytest target resolves outside the workspace: ${target}`);

    validated.push(nodeParts.length > 0 ? `${pathPart}::${nodeParts.join("::")}` : pathPart);
  }
  return validated;
}

export function buildVerificationEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const upper = name.toUpperCase();
    if (upper.startsWith("REPORELAY_") || SENSITIVE_ENV_NAME.test(upper) || BLOCKED_PYTHON_ENV.has(upper)) continue;
    sanitized[name] = value;
  }
  sanitized.PYTHONNOUSERSITE = "1";
  return sanitized;
}

async function runProcess(
  executable: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<VerificationResult> {
  return await new Promise<VerificationResult>((resolveRun, rejectRun) => {
    const child = spawn(executable, args, {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildVerificationEnvironment(),
    });

    let stdout = "";
    let stderr = "";
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      const appended = appendBounded(stdout, chunk);
      stdout = appended.value;
      stdoutTruncated ||= appended.truncated;
    });
    child.stderr.on("data", (chunk: string) => {
      const appended = appendBounded(stderr, chunk);
      stderr = appended.value;
      stderrTruncated ||= appended.truncated;
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    timer.unref();

    child.once("error", (error) => {
      clearTimeout(timer);
      rejectRun(new Error(`Unable to start pytest: ${error.message}`));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (stdoutTruncated) stdout += "\n[stdout truncated by RepoRelay]";
      if (stderrTruncated) stderr += "\n[stderr truncated by RepoRelay]";
      resolveRun({ exitCode: code ?? -1, timedOut, stdout, stderr });
    });
  });
}

function appendBounded(current: string, chunk: string): { value: string; truncated: boolean } {
  if (current.length >= MAX_CAPTURE_CHARACTERS) return { value: current, truncated: true };
  const remaining = MAX_CAPTURE_CHARACTERS - current.length;
  if (chunk.length <= remaining) return { value: current + chunk, truncated: false };
  return { value: current + chunk.slice(0, remaining), truncated: true };
}

function isPathInside(path: string, root: string): boolean {
  const relationship = relative(root, path);
  return relationship === "" || (!isAbsolute(relationship) && relationship !== ".." && !relationship.startsWith(`..${sep}`));
}
