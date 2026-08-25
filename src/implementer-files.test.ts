import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  applyEditableTextEdits,
  createEditableTextFile,
  ImplementerAccessDeniedError,
  inspectEditableTextFile,
  replaceEditableTextFile,
} from "./implementer-files.js";

const runRoot = await realpath(await mkdtemp(join(tmpdir(), "reporelay-implementer-files-test-")));
const workspace = join(runRoot, "workspace");
const outside = join(runRoot, "outside");
await mkdir(join(workspace, "src"), { recursive: true });
await mkdir(join(workspace, ".github", "workflows"), { recursive: true });
await mkdir(outside, { recursive: true });
await writeFile(join(workspace, "src", "example.py"), "value = 1\n", "utf8");
await writeFile(join(workspace, "AGENTS.md"), "protected\n", "utf8");
await writeFile(join(workspace, ".github", "workflows", "ci.yml"), "name: ci\n", "utf8");
await writeFile(join(workspace, ".env"), "SECRET=x\n", "utf8");
await writeFile(join(outside, "outside.txt"), "outside\n", "utf8");
await symlink(outside, join(workspace, "escape"), process.platform === "win32" ? "junction" : "dir");

const initial = await inspectEditableTextFile(workspace, "src/example.py");
assert.equal(initial.content, "value = 1\n");
assert.match(initial.sha256, /^[0-9a-f]{64}$/);

const edited = await applyEditableTextEdits(workspace, "src/example.py", initial.sha256, [{
  oldText: "value = 1",
  newText: "value = 2",
}]);
assert.equal(edited.content, "value = 2\n");
assert.equal(await readFile(join(workspace, "src", "example.py"), "utf8"), "value = 2\n");

await assert.rejects(
  () => replaceEditableTextFile(workspace, "src/example.py", "stale\n", initial.sha256),
  ImplementerAccessDeniedError,
);

const created = await createEditableTextFile(workspace, "src/new_module.py", "answer = 42\n");
assert.equal(created.content, "answer = 42\n");
await assert.rejects(
  () => createEditableTextFile(workspace, "src/new_module.py", "overwrite\n"),
  ImplementerAccessDeniedError,
);

for (const path of ["../outside/outside.txt", "escape/outside.txt", ".env", "AGENTS.md", ".github/workflows/ci.yml"]) {
  await assert.rejects(() => inspectEditableTextFile(workspace, path), ImplementerAccessDeniedError);
}
await assert.rejects(
  () => createEditableTextFile(workspace, ".ai-handoff/NEXT_TASK.md", "no\n"),
  ImplementerAccessDeniedError,
);

console.log(`Implementer file fixtures preserved at ${runRoot}`);
