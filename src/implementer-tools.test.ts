import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig } from "./config.js";
import { IMPLEMENTER_TOOL_NAMES, registerImplementerTools } from "./implementer-tools.js";
import { registerRepoRelayTools } from "./server.js";
import { WorkspaceRegistry } from "./workspaces.js";

const runRoot = await realpath(await mkdtemp(join(tmpdir(), "reporelay-implementer-tools-test-")));
const workspaceRoot = join(runRoot, "workspace");
await mkdir(join(workspaceRoot, "src"), { recursive: true });
await writeFile(join(workspaceRoot, "src", "example.py"), "value = 1\n", "utf8");
await writeFile(join(workspaceRoot, "AGENTS.md"), "protected\n", "utf8");

const config = loadConfig({
  REPORELAY_ALLOWED_ROOTS: runRoot,
  REPORELAY_BRIDGE_SECRET: "i".repeat(64),
  REPORELAY_HANDOFF_WRITES: "0",
  REPORELAY_ALLOWED_HOSTS: "127.0.0.1",
});
const workspaces = new WorkspaceRegistry(config);
const server = new McpServer({ name: "reporelay-implementer-test", version: "1.0.0" });
registerRepoRelayTools(server, config, workspaces);
registerImplementerTools(server, workspaces, { pythonExecutable: "python" });

const client = new Client({ name: "reporelay-implementer-test-client", version: "1.0.0" });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await server.connect(serverTransport);
await client.connect(clientTransport);

function structured(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  assert.equal(result.isError, undefined);
  assert.ok(result.structuredContent);
  return result.structuredContent as Record<string, unknown>;
}

try {
  const listed = await client.listTools();
  const expected = ["list_files", "open_workspace", "read_file", "search_files", ...IMPLEMENTER_TOOL_NAMES].sort();
  assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), expected);
  assert.ok(!listed.tools.some((tool) => /delete|commit|push|reset|checkout|shell|command/i.test(tool.name)));

  const opened = structured(await client.callTool({ name: "open_workspace", arguments: { path: workspaceRoot } }));
  const workspaceId = String(opened.workspaceId);
  const inspected = String(structured(await client.callTool({
    name: "inspect_editable_file",
    arguments: { workspaceId, path: "src/example.py" },
  })).result);
  const sha256 = /sha256: ([0-9a-f]{64})/.exec(inspected)?.[1];
  assert.ok(sha256);

  structured(await client.callTool({
    name: "apply_text_edits",
    arguments: {
      workspaceId,
      path: "src/example.py",
      expectedSha256: sha256,
      edits: [{ oldText: "value = 1", newText: "value = 2" }],
    },
  }));
  assert.equal(
    structured(await client.callTool({ name: "read_file", arguments: { workspaceId, path: "src/example.py" } })).result,
    "value = 2\n",
  );

  const protectedWrite = await client.callTool({
    name: "replace_file",
    arguments: { workspaceId, path: "AGENTS.md", expectedSha256: "0".repeat(64), content: "changed\n" },
  });
  assert.equal(protectedWrite.isError, true);
} finally {
  await client.close();
  await server.close();
}

console.log(`Implementer MCP fixture preserved at ${runRoot}`);
