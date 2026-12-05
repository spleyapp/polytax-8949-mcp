import assert from "node:assert/strict";
import { spawn, execSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = dirname(fileURLToPath(import.meta.url));
const BIN = resolve(DIR, "../bin/polytax-8949-mcp.mjs");

console.log("=== polytax-8949-mcp Smoke Test ===");

// 1. CLI --demo --json against live Polymarket Data API v2
const cliRaw = execSync(`node "${BIN}" --demo --json`, { encoding: "utf8", timeout: 25000 });
const cliData = JSON.parse(cliRaw);
assert.equal(cliData.readOnly, true);
assert.ok(cliData.recordsScanned > 0, "Expected live Polymarket records");
assert.equal(cliData.upgradeExports.payToEvm, "0xa32816145ddB4c141E635022fE50917f3ec4b978");
console.log(`✅ CLI --demo PASS (${cliData.recordsScanned} live records, dangling $0 = $${cliData.danglingZeroMissedWriteOffUsd})`);

// 2. MCP stdio JSON-RPC initialize + tools/list + tools/call (get_x402_payment_info & get_demo_whale_tax_audit)
await new Promise((res, rej) => {
  const child = spawn("node", [BIN], { stdio: ["pipe", "pipe", "pipe"] });
  const responses = [];
  let buf = "";

  child.stdout.on("data", (chunk) => {
    buf += chunk.toString();
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const l of lines) {
      if (!l.trim()) continue;
      responses.push(JSON.parse(l));
      if (responses.length === 4) {
        child.kill();
        try {
          assert.equal(responses[0].result.serverInfo.name, "polytax-8949-mcp");
          assert.equal(responses[1].result.tools.length, 3);
          const x402Info = JSON.parse(responses[2].result.content[0].text);
          assert.equal(x402Info.payToEvm, "0xa32816145ddB4c141E635022fE50917f3ec4b978");
          const demoAudit = JSON.parse(responses[3].result.content[0].text);
          assert.ok(demoAudit.audit.recordsScanned > 0);
          console.log(`✅ MCP stdio JSON-RPC PASS (3 tools, live get_demo_whale_tax_audit returned ${demoAudit.audit.recordsScanned} records)`);
          res();
        } catch (e) {
          rej(e);
        }
      }
    }
  });
  child.on("error", rej);

  const send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n");
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } } });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_x402_payment_info", arguments: {} } });
  send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_demo_whale_tax_audit", arguments: { bracket: 32 } } });
});
console.log("🎉 ALL polytax-8949-mcp SMOKE TESTS PASSED!");
