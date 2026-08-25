import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { buildVerificationEnvironment, validateTargets } from "./implementer-verify.js";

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

const sanitized = buildVerificationEnvironment({
  PATH: "fixture-path",
  HOME: "fixture-home",
  REPORELAY_BRIDGE_SECRET: "bridge-secret",
  OPENAI_API_KEY: "api-secret",
  GITHUB_TOKEN: "token-secret",
  PYTHONPATH: "unsafe-python-path",
  PYTEST_ADDOPTS: "--capture=no",
});
assert.equal(sanitized.PATH, "fixture-path");
assert.equal(sanitized.HOME, "fixture-home");
assert.equal(sanitized.PYTHONNOUSERSITE, "1");
assert.equal(sanitized.REPORELAY_BRIDGE_SECRET, undefined);
assert.equal(sanitized.OPENAI_API_KEY, undefined);
assert.equal(sanitized.GITHUB_TOKEN, undefined);
assert.equal(sanitized.PYTHONPATH, undefined);
assert.equal(sanitized.PYTEST_ADDOPTS, undefined);

console.log(`Implementer verification fixture preserved at ${workspace}`);
