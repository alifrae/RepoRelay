import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { getGitDiff, getGitStatus } from "./implementer-git.js";

const execFileAsync = promisify(execFile);
const repository = await realpath(await mkdtemp(join(tmpdir(), "reporelay-implementer-git-test-")));
await execFileAsync("git", ["-C", repository, "init"]);
await execFileAsync("git", ["-C", repository, "config", "user.email", "reporelay@example.invalid"]);
await execFileAsync("git", ["-C", repository, "config", "user.name", "RepoRelay Test"]);
await writeFile(join(repository, "tracked.txt"), "before\n", "utf8");
await writeFile(join(repository, ".env"), "SECRET=before-sensitive-marker\n", "utf8");
await execFileAsync("git", ["-C", repository, "add", "tracked.txt", ".env"]);
await execFileAsync("git", ["-C", repository, "commit", "-m", "fixture"]);

await writeFile(join(repository, "tracked.txt"), "after\n", "utf8");
await writeFile(join(repository, ".env"), "SECRET=after-sensitive-marker\n", "utf8");
await writeFile(join(repository, "untracked.txt"), "new\n", "utf8");

const status = await getGitStatus(repository);
assert.match(status, /tracked\.txt/);
assert.match(status, /untracked\.txt/);

const diff = await getGitDiff(repository);
assert.match(diff, /-before/);
assert.match(diff, /\+after/);
assert.doesNotMatch(diff, /sensitive-marker/);
assert.doesNotMatch(diff, /\.env/);

const nested = join(repository, "nested");
await mkdir(nested);
await assert.rejects(() => getGitStatus(nested), /repository root/);

console.log(`Implementer Git fixture preserved at ${repository}`);
