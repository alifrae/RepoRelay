import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { validateTargets } from "./implementer-verify.js";

const workspace = await realpath(await mkdtemp(join(tmpdir(), "reporelay-implementer-verify-test-")));
await mkdir(join(workspace, "tests"));
await writeFile(join(workspace, "tests", "test_example.py"), "def test_example():\n    assert True\n", "utf8");

assert.deepEqual(
  await validateTargets(workspace, ["tests/test_example.py::test_example"]),
  ["tests/test_example.py::test_example"],
);
await assert.rejects(() => validateTargets(workspace, ["../outside.py"]), /Invalid pytest target|outside/);
await assert.rejects(() => validateTargets(workspace, ["-q"]), /Invalid pytest target/);
const absoluteTarget = join(workspace, "tests", "test_example.py");
assert.equal(isAbsolute(absoluteTarget), true);
await assert.rejects(() => validateTargets(workspace, [absoluteTarget]), /Invalid pytest target/);
await assert.rejects(() => validateTargets(workspace, []), /between 1 and 20/);

console.log(`Implementer verification fixture preserved at ${workspace}`);
