import { createHash } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { TextDecoder } from "node:util";

const MAX_EDIT_BYTES = 1024 * 1024;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

const BLOCKED_PATH_SEGMENTS = new Set([
  ".git",
  ".hg",
  ".svn",
  ".aws",
  ".azure",
  ".gnupg",
  ".kube",
  ".ssh",
  ".ai-handoff",
  "secrets",
]);

const BLOCKED_FILENAMES = new Set([
  ".npmrc",
  ".netrc",
  ".git-credentials",
  "credentials",
  "credentials.json",
  "id_rsa",
  "id_ed25519",
  "agents.md",
  "claude.md",
  "gemini.md",
]);

const BLOCKED_EXTENSIONS = new Set([
  ".jks",
  ".key",
  ".kdbx",
  ".p12",
  ".pem",
  ".pfx",
  ".ppk",
]);

export class ImplementerAccessDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImplementerAccessDeniedError";
  }
}

export interface EditableFileSnapshot {
  path: string;
  sha256: string;
  size: number;
  content: string;
}

export interface TextEdit {
  oldText: string;
  newText: string;
  expectedOccurrences?: number;
}

interface SafeExistingPath {
  absolutePath: string;
  relativePath: string;
  stats: Awaited<ReturnType<typeof lstat>>;
}

export async function inspectEditableTextFile(workspaceRoot: string, inputPath: string): Promise<EditableFileSnapshot> {
  const safePath = await resolveExistingPath(workspaceRoot, inputPath, "file");
  const handle = await open(safePath.absolutePath, "r");
  try {
    await verifyOpenHandle(workspaceRoot, inputPath, safePath, handle);
    const bytes = await readBoundedBytes(handle);
    return snapshot(safePath.relativePath, bytes);
  } finally {
    await handle.close();
  }
}

export async function replaceEditableTextFile(
  workspaceRoot: string,
  inputPath: string,
  content: string,
  expectedSha256: string,
): Promise<EditableFileSnapshot> {
  assertSha256(expectedSha256);
  const bytes = encodeBoundedContent(content);
  const safePath = await resolveExistingPath(workspaceRoot, inputPath, "file");
  const handle = await open(safePath.absolutePath, "r+");
  try {
    await verifyOpenHandle(workspaceRoot, inputPath, safePath, handle);
    const currentBytes = await readBoundedBytes(handle);
    const currentSha256 = digest(currentBytes);
    if (currentSha256 !== expectedSha256) {
      throw new ImplementerAccessDeniedError(
        `File changed since inspection: ${safePath.relativePath}. Expected ${expectedSha256}, found ${currentSha256}.`,
      );
    }
    await writeHandleAtStart(handle, bytes);
    return snapshot(safePath.relativePath, bytes);
  } finally {
    await handle.close();
  }
}

export async function createEditableTextFile(
  workspaceRoot: string,
  inputPath: string,
  content: string,
): Promise<EditableFileSnapshot> {
  const bytes = encodeBoundedContent(content);
  const canonicalRoot = await canonicalDirectory(workspaceRoot, "Workspace root");
  const relativePath = normalizeRequestedPath(inputPath);
  assertImplementerPathAllowed(relativePath);

  const candidate = resolve(canonicalRoot, relativePath);
  if (!isPathInside(candidate, canonicalRoot)) {
    throw new ImplementerAccessDeniedError(`Path is outside the workspace root: ${inputPath}`);
  }

  const requestedParent = dirname(candidate);
  const parentRelative = relative(canonicalRoot, requestedParent) || ".";
  const safeParent = await resolveExistingPath(canonicalRoot, parentRelative, "directory");
  if (!samePath(safeParent.absolutePath, requestedParent)) {
    throw new ImplementerAccessDeniedError("New files cannot be created through redirected parent directories.");
  }

  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(candidate, "wx", 0o600);
  } catch (error) {
    if (isErrorCode(error, "EEXIST")) {
      throw new ImplementerAccessDeniedError(`File already exists: ${relativePath}. Inspect it and use replace_file instead.`);
    }
    throw error;
  }

  try {
    await writeHandleAtStart(handle, bytes);
    return snapshot(toWorkspacePath(relativePath), bytes);
  } finally {
    await handle.close();
  }
}

export async function applyEditableTextEdits(
  workspaceRoot: string,
  inputPath: string,
  expectedSha256: string,
  edits: readonly TextEdit[],
): Promise<EditableFileSnapshot> {
  if (edits.length === 0) throw new Error("At least one text edit is required.");
  const current = await inspectEditableTextFile(workspaceRoot, inputPath);
  if (current.sha256 !== expectedSha256) {
    throw new ImplementerAccessDeniedError(
      `File changed since inspection: ${current.path}. Expected ${expectedSha256}, found ${current.sha256}.`,
    );
  }

  let content = current.content;
  for (const edit of edits) {
    if (!edit.oldText) throw new Error("Text edit oldText must not be empty.");
    const expectedOccurrences = edit.expectedOccurrences ?? 1;
    if (!Number.isInteger(expectedOccurrences) || expectedOccurrences < 1 || expectedOccurrences > 100) {
      throw new Error("Text edit expectedOccurrences must be an integer between 1 and 100.");
    }
    const occurrences = countOccurrences(content, edit.oldText);
    if (occurrences !== expectedOccurrences) {
      throw new ImplementerAccessDeniedError(
        `Text edit precondition failed for ${current.path}: expected ${expectedOccurrences} occurrence(s), found ${occurrences}.`,
      );
    }
    content = content.split(edit.oldText).join(edit.newText);
    encodeBoundedContent(content);
  }

  return await replaceEditableTextFile(workspaceRoot, inputPath, content, expectedSha256);
}

function normalizeRequestedPath(inputPath: string): string {
  if (!inputPath.trim() || isAbsolute(inputPath)) {
    throw new ImplementerAccessDeniedError("Implementer paths must be non-empty and repository-relative.");
  }
  const normalized = inputPath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.some((segment) => segment === "." || segment === "..")) {
    throw new ImplementerAccessDeniedError("Traversal segments are not allowed in implementer paths.");
  }
  if (segments.length === 0) throw new ImplementerAccessDeniedError("Implementer path is empty.");
  return segments.join(sep);
}

function assertImplementerPathAllowed(relativePath: string): void {
  const segments = relativePath.split(/[\\/]+/).filter(Boolean);
  for (const segment of segments) {
    const normalized = segment.toLowerCase();
    if (BLOCKED_PATH_SEGMENTS.has(normalized)) {
      throw new ImplementerAccessDeniedError(`Protected repository path cannot be edited: ${toWorkspacePath(relativePath)}`);
    }
  }

  if (process.platform === "win32" && segments.some((segment) => segment.includes(":"))) {
    throw new ImplementerAccessDeniedError("Windows alternate data streams cannot be edited.");
  }

  const normalizedSegments = segments.map((segment) => segment.toLowerCase());
  if (normalizedSegments[0] === ".github" && normalizedSegments[1] === "workflows") {
    throw new ImplementerAccessDeniedError("GitHub workflow files are protected from the implementer profile.");
  }

  const filename = basename(relativePath).toLowerCase();
  if (
    (filename === ".env" || (filename.startsWith(".env.") && filename !== ".env.example"))
    || BLOCKED_FILENAMES.has(filename)
    || [...BLOCKED_EXTENSIONS].some((extension) => filename.endsWith(extension))
  ) {
    throw new ImplementerAccessDeniedError(`Protected repository file cannot be edited: ${toWorkspacePath(relativePath)}`);
  }
}

async function resolveExistingPath(
  workspaceRoot: string,
  inputPath: string,
  expectedType?: "file" | "directory",
): Promise<SafeExistingPath> {
  const canonicalRoot = await canonicalDirectory(workspaceRoot, "Workspace root");
  const normalizedInput = inputPath === "." ? "." : normalizeRequestedPath(inputPath);
  const candidate = resolve(canonicalRoot, normalizedInput);
  if (!isPathInside(candidate, canonicalRoot)) {
    throw new ImplementerAccessDeniedError(`Path is outside the workspace root: ${inputPath}`);
  }

  const relativeCandidate = relative(canonicalRoot, candidate) || ".";
  if (relativeCandidate !== ".") assertImplementerPathAllowed(relativeCandidate);
  await assertNoRedirectingSegments(canonicalRoot, candidate, canonicalRoot);

  let stats: Awaited<ReturnType<typeof lstat>>;
  try {
    stats = await lstat(candidate);
  } catch {
    throw new ImplementerAccessDeniedError(`Path does not exist: ${inputPath}`);
  }
  if (stats.isSymbolicLink()) throw new ImplementerAccessDeniedError(`Links and junctions cannot be edited: ${inputPath}`);
  if (expectedType === "file" && !stats.isFile()) throw new ImplementerAccessDeniedError(`Expected a regular file: ${inputPath}`);
  if (expectedType === "directory" && !stats.isDirectory()) throw new ImplementerAccessDeniedError(`Expected a directory: ${inputPath}`);
  if (stats.isFile() && stats.nlink > 1) throw new ImplementerAccessDeniedError(`Hard-linked files cannot be edited: ${inputPath}`);

  const canonicalTarget = await realpath(candidate);
  if (!isPathInside(canonicalTarget, canonicalRoot)) {
    throw new ImplementerAccessDeniedError(`Path resolves outside the workspace root: ${inputPath}`);
  }
  const canonicalRelative = relative(canonicalRoot, canonicalTarget) || ".";
  if (canonicalRelative !== ".") assertImplementerPathAllowed(canonicalRelative);

  return {
    absolutePath: canonicalTarget,
    relativePath: toWorkspacePath(canonicalRelative),
    stats,
  };
}

async function canonicalDirectory(path: string, label: string): Promise<string> {
  const lexicalPath = resolve(path);
  let stats: Awaited<ReturnType<typeof lstat>>;
  try {
    stats = await lstat(lexicalPath);
  } catch {
    throw new ImplementerAccessDeniedError(`${label} does not exist.`);
  }
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new ImplementerAccessDeniedError(`${label} must be a real directory, not a link or junction.`);
  }
  const canonicalPath = await realpath(lexicalPath);
  if (!samePath(lexicalPath, canonicalPath)) {
    throw new ImplementerAccessDeniedError(`${label} must use its canonical filesystem path.`);
  }
  return canonicalPath;
}

async function assertNoRedirectingSegments(
  lexicalRoot: string,
  lexicalTarget: string,
  canonicalRoot: string,
): Promise<void> {
  const relationship = relative(lexicalRoot, lexicalTarget);
  if (relationship === "") return;
  if (isAbsolute(relationship) || relationship === ".." || relationship.startsWith(`..${sep}`)) {
    throw new ImplementerAccessDeniedError("Path is outside the canonical workspace root.");
  }

  let current = lexicalRoot;
  for (const segment of relationship.split(sep).filter(Boolean)) {
    current = join(current, segment);
    let stats: Awaited<ReturnType<typeof lstat>>;
    try {
      stats = await lstat(current);
    } catch {
      throw new ImplementerAccessDeniedError("Safe resolution requires every target path segment to exist.");
    }
    if (stats.isSymbolicLink()) {
      throw new ImplementerAccessDeniedError("Symbolic links and Windows junctions are not allowed in implementer paths.");
    }
    const canonicalSegment = await realpath(current);
    if (!isPathInside(canonicalSegment, canonicalRoot)) {
      throw new ImplementerAccessDeniedError("A path segment resolves outside the canonical workspace root.");
    }
  }
}

async function verifyOpenHandle(
  workspaceRoot: string,
  inputPath: string,
  expectedPath: SafeExistingPath,
  handle: Awaited<ReturnType<typeof open>>,
): Promise<void> {
  const currentPath = await resolveExistingPath(workspaceRoot, inputPath, "file");
  const openedStats = await handle.stat();
  const currentStats = currentPath.stats;
  if (
    !samePath(currentPath.absolutePath, expectedPath.absolutePath)
    || openedStats.dev !== expectedPath.stats.dev
    || openedStats.ino !== expectedPath.stats.ino
    || openedStats.dev !== currentStats.dev
    || openedStats.ino !== currentStats.ino
  ) {
    throw new ImplementerAccessDeniedError("File identity changed during the operation.");
  }
}

async function readBoundedBytes(handle: Awaited<ReturnType<typeof open>>): Promise<Buffer> {
  const stats = await handle.stat();
  if (stats.size > MAX_EDIT_BYTES) throw new Error(`Editable file exceeds the ${MAX_EDIT_BYTES}-byte limit.`);
  return await handle.readFile();
}

async function writeHandleAtStart(handle: Awaited<ReturnType<typeof open>>, bytes: Buffer): Promise<void> {
  await handle.truncate(0);
  if (bytes.length > 0) await handle.write(bytes, 0, bytes.length, 0);
  await handle.truncate(bytes.length);
  await handle.sync();
}

function snapshot(path: string, bytes: Buffer): EditableFileSnapshot {
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ImplementerAccessDeniedError(`Only valid UTF-8 text files can be edited: ${path}`);
  }
  return { path, sha256: digest(bytes), size: bytes.length, content };
}

function encodeBoundedContent(content: string): Buffer {
  const bytes = Buffer.from(content, "utf8");
  if (bytes.length > MAX_EDIT_BYTES) throw new Error(`Edit content exceeds the ${MAX_EDIT_BYTES}-byte limit.`);
  return bytes;
}

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function assertSha256(value: string): void {
  if (!SHA256_PATTERN.test(value)) throw new Error("expectedSha256 must be a lowercase SHA-256 hex digest.");
}

function countOccurrences(content: string, needle: string): number {
  return content.split(needle).length - 1;
}

function isPathInside(path: string, root: string): boolean {
  const relationship = relative(root, path);
  return relationship === "" || (!isAbsolute(relationship) && relationship !== ".." && !relationship.startsWith(`..${sep}`));
}

function samePath(left: string, right: string): boolean {
  const normalizedLeft = resolve(left);
  const normalizedRight = resolve(right);
  return process.platform === "win32"
    ? normalizedLeft.toLocaleLowerCase() === normalizedRight.toLocaleLowerCase()
    : normalizedLeft === normalizedRight;
}

function toWorkspacePath(path: string): string {
  if (!path || path === ".") return ".";
  return path.split(sep).join("/");
}

function isErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}
