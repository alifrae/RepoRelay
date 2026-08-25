import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MAX_GIT_BUFFER = 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;

const BLOCKED_REVIEW_PATH_SEGMENTS = new Set([
  ".git",
  ".hg",
  ".svn",
  ".aws",
  ".azure",
  ".gnupg",
  ".kube",
  ".ssh",
  "secrets",
]);

const BLOCKED_REVIEW_FILENAMES = new Set([
  ".npmrc",
  ".netrc",
  ".git-credentials",
  "credentials",
  "credentials.json",
  "id_rsa",
  "id_ed25519",
]);

const BLOCKED_REVIEW_EXTENSIONS = new Set([
  ".jks",
  ".key",
  ".kdbx",
  ".p12",
  ".pem",
  ".pfx",
  ".ppk",
]);

export async function getGitStatus(workspaceRoot: string): Promise<string> {
  await assertRepositoryRoot(workspaceRoot);
  return await runGit(workspaceRoot, ["status", "--short", "--branch", "--untracked-files=all"]);
}

export async function getGitDiff(workspaceRoot: string, staged = false): Promise<string> {
  await assertRepositoryRoot(workspaceRoot);
  const baseArgs = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"];
  if (staged) baseArgs.push("--cached");

  const changedFilesRaw = await runGitRaw(workspaceRoot, [...baseArgs, "--name-only", "-z"]);
  const safeFiles = changedFilesRaw
    .split("\0")
    .filter(Boolean)
    .filter((path) => !isSensitiveReviewPath(path));
  if (safeFiles.length === 0) return "No safe diff output.";

  return await runGit(workspaceRoot, [...baseArgs, "--", ...safeFiles]);
}

async function assertRepositoryRoot(workspaceRoot: string): Promise<void> {
  const canonicalWorkspace = await realpath(resolve(workspaceRoot));
  const reportedRoot = (await runGit(canonicalWorkspace, ["rev-parse", "--show-toplevel"])).trim();
  let canonicalReported: string;
  try {
    canonicalReported = await realpath(resolve(reportedRoot));
  } catch {
    throw new Error("Git reported a repository root that cannot be resolved safely.");
  }
  if (!samePath(canonicalWorkspace, canonicalReported)) {
    throw new Error("Implementer Git tools require the approved workspace itself to be the Git repository root.");
  }
}

async function runGit(workspaceRoot: string, commandArgs: string[]): Promise<string> {
  const output = (await runGitRaw(workspaceRoot, commandArgs)).trimEnd();
  return output || "No output.";
}

async function runGitRaw(workspaceRoot: string, commandArgs: string[]): Promise<string> {
  try {
    const { stdout, stderr } = await execFileAsync(
      "git",
      [
        "-c", "core.pager=cat",
        "-c", "pager.diff=false",
        "-c", "core.fsmonitor=false",
        "-C", workspaceRoot,
        ...commandArgs,
      ],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: MAX_GIT_BUFFER,
        env: {
          ...process.env,
          GIT_PAGER: "cat",
          GIT_EXTERNAL_DIFF: "",
          GIT_OPTIONAL_LOCKS: "0",
          GIT_LITERAL_PATHSPECS: "1",
        },
      },
    );
    if (stderr) {
      const cleanStderr = stderr.trim();
      if (cleanStderr) throw new Error(cleanStderr.slice(0, 2_000));
    }
    return stdout;
  } catch (error) {
    const details = processErrorDetails(error);
    throw new Error(`Git inspection failed${details ? `: ${details}` : "."}`);
  }
}

function isSensitiveReviewPath(path: string): boolean {
  const normalizedPath = path.replace(/\\/g, "/");
  const segments = normalizedPath.split("/").filter(Boolean);
  if (segments.some((segment) => BLOCKED_REVIEW_PATH_SEGMENTS.has(segment.toLowerCase()))) return true;

  const filename = basename(normalizedPath).toLowerCase();
  return (filename === ".env" || (filename.startsWith(".env.") && filename !== ".env.example"))
    || BLOCKED_REVIEW_FILENAMES.has(filename)
    || [...BLOCKED_REVIEW_EXTENSIONS].some((extension) => filename.endsWith(extension));
}

function processErrorDetails(error: unknown): string {
  if (!error || typeof error !== "object") return String(error);
  const candidate = error as { message?: unknown; stderr?: unknown; stdout?: unknown };
  const stderr = typeof candidate.stderr === "string" ? candidate.stderr.trim() : "";
  const stdout = typeof candidate.stdout === "string" ? candidate.stdout.trim() : "";
  if (stderr) return stderr.slice(0, 2_000);
  if (stdout) return stdout.slice(0, 2_000);
  return typeof candidate.message === "string" ? candidate.message.slice(0, 2_000) : "";
}

function samePath(left: string, right: string): boolean {
  const normalizedLeft = resolve(left);
  const normalizedRight = resolve(right);
  return process.platform === "win32"
    ? normalizedLeft.toLocaleLowerCase() === normalizedRight.toLocaleLowerCase()
    : normalizedLeft === normalizedRight;
}
