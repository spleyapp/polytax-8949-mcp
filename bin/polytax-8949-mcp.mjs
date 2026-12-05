#!/usr/bin/env node
/**
 * PolyTax8949 — Zero-Dependency MCP Server & CLI (100% Read-Only)
 * Audits 2026 Polymarket wallets via live data-api.polymarket.com/v2 for:
 *  - FIFO vs. HIFO realized PnL
 *  - Dangling $0 expired losing shares (missed tax write-offs)
 *  - Dec-31 tax-loss harvest opportunities (24% / 32% / 37% savings)
 *  - ERC-1155 NegRisk SPLIT/MERGE flags & IRS Form 1099-DA exposure
 *
 * Usage:
 *   MCP stdio mode: npx -y github:spleyapp/polytax-8949-mcp
 *   CLI demo mode:  npx -y github:spleyapp/polytax-8949-mcp --demo
 *   CLI wallet:     npx -y github:spleyapp/polytax-8949-mcp --wallet 0x... --bracket 32 [--json]
 */

import readline from "node:readline";

const LIVE_URL = "https://polytax8949.netlify.app";
const DATA_API = "https://data-api.polymarket.com/v2";
const EVM_PAYTO = "0xa32816145ddB4c141E635022fE50917f3ec4b978";
const SOL_PAYTO = "7dhXhA8b3CPP8oZDK8kF74jPWmHnwK8ykDUNyFZecce4";
const EVM_RE = /^0x[0-9a-fA-F]{40}$/;

function r2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { "User-Agent": "polytax-8949-mcp/1.0.0", Accept: "application/json" },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error(`Polymarket Data API v2 HTTP ${res.status}`);
  return res.json();
}

async function paginate(baseUrl, maxPages = 3, limit = 100) {
  const out = [];
  let cursor = null;
  for (let i = 0; i < maxPages; i++) {
    const sep = baseUrl.includes("?") ? "&" : "?";
    const url = cursor
      ? `${baseUrl}${sep}limit=${limit}&cursor=${encodeURIComponent(cursor)}`
      : `${baseUrl}${sep}limit=${limit}`;
    const data = await fetchJson(url);
    const items = Array.isArray(data?.data) ? data.data : [];
    out.push(...items);
    const pag = data?.pagination || {};
    if (!pag.has_more || !pag.next_cursor || items.length === 0) break;
    cursor = pag.next_cursor;
  }
  return out;
}

async function getDemoWhale() {
  const lb = await fetchJson(`${DATA_API}/leaderboard?limit=5`);
  const rows = Array.isArray(lb?.data) ? lb.data : [];
  const pick = rows[1] || rows[0];
  if (!pick?.user_id) throw new Error("No active Polymarket leaderboard trader found");
  return {
    address: pick.user_id,
    userName: pick.user_name || pick.user_id.slice(0, 10),
    leaderboardPnlUsd: r2(pick.pnl || 0),
  };
}

function getYear(ts) {
  if (!ts) return 2026;
  const ms = ts > 1e12 ? ts : ts * 1000;
  return new Date(ms).getUTCFullYear();
}

function matchLots(activities, method, taxYear) {
  const sorted = [...activities].sort((a, b) => Number(a.timestamp || 0) - Number(b.timestamp || 0));
  const lots = new Map();
  let proceeds = 0;
  let basis = 0;
  let count = 0;
  let splitCount = 0;
  let mergeCount = 0;

  for (const ev of sorted) {
    const type = String(ev.type || "TRADE").toUpperCase();
    const side = String(ev.side || "").toUpperCase();
    const ts = Number(ev.timestamp || 0);
    const size = Math.abs(Number(ev.size || 0));
    const usdc = Math.abs(Number(ev.usdc_size || 0));
    const price = Number(ev.price || (size > 0 ? usdc / size : 0));
    const key = ev.token_id || `${ev.condition_id}:${ev.outcome || "Yes"}`;

    if (type === "SPLIT") {
      splitCount++;
      continue;
    }
    if (type === "MERGE") {
      mergeCount++;
      continue;
    }
    if (type === "TRADE" && side === "BUY" && size > 0) {
      if (!lots.has(key)) lots.set(key, []);
      lots.get(key).push({ qty: size, unitCost: usdc > 0 ? usdc / size : price });
      continue;
    }
    if ((type === "TRADE" && side === "SELL") || type === "REDEEM") {
      const qty = size > 0 ? size : usdc;
      const totProc = usdc > 0 ? usdc : qty * (type === "REDEEM" ? 1 : price);
      if (qty <= 0 || getYear(ts) !== taxYear) continue;
      const unitProc = totProc / qty;
      const q = lots.get(key) || [];
      if (method === "hifo" && q.length > 1) q.sort((a, b) => b.unitCost - a.unitCost);
      let rem = qty;
      while (rem > 1e-6 && q.length > 0) {
        const take = Math.min(rem, q[0].qty);
        proceeds += take * unitProc;
        basis += take * q[0].unitCost;
        q[0].qty -= take;
        rem -= take;
        if (q[0].qty <= 1e-6) q.shift();
      }
      if (rem > 1e-5) {
        proceeds += rem * unitProc;
        basis += rem * (type === "REDEEM" ? 0.5 : Math.min(0.99, Math.max(0.01, unitProc)));
      }
      count++;
    }
  }
  return { count, proceeds: r2(proceeds), basis: r2(basis), netPnl: r2(proceeds - basis), splitCount, mergeCount };
}

async function scanPolymarketWallet(address, { year = 2026, bracket = 32 } = {}) {
  const clean = String(address || "").trim().toLowerCase();
  if (!EVM_RE.test(clean)) throw new Error("Invalid Polygon 0x address.");

  const [openPos, closedPos, activities] = await Promise.all([
    paginate(`${DATA_API}/positions?user=${clean}&status=OPEN`, 3, 100),
    paginate(`${DATA_API}/positions?user=${clean}&status=CLOSED`, 3, 100),
    paginate(`${DATA_API}/activity?user=${clean}`, 3, 200),
  ]);

  const fifoAct = matchLots(activities, "fifo", year);
  const hifoAct = matchLots(activities, "hifo", year);

  let closedBasis = 0;
  let closedPnl = 0;
  let negRiskPositions = 0;
  for (const p of closedPos) {
    if (p.negative_risk) negRiskPositions++;
    if (p.last_event_at && getYear(p.last_event_at) !== year) continue;
    const cb = Math.max(0, Math.abs(Number(p.total_size || 0)) * Number(p.avg_price || 0));
    closedBasis += cb;
    closedPnl += Number(p.realized_pnl || 0);
  }

  const todayIso = new Date().toISOString().slice(0, 10);
  const rate = Math.min(0.5, Math.max(0.1, Number(bracket || 32) / 100));
  const danglingZero = [];
  const harvestable = [];

  for (const p of openPos) {
    if (p.negative_risk) negRiskPositions++;
    const size = Number(p.current_size || 0);
    const curPrice = Number(p.current_price || 0);
    const curVal = Number(p.current_value || 0);
    const cost = Number(p.entry_cost_usdc || p.total_cost_usdc || size * Number(p.avg_price || 0));
    const unreal = Number(p.unrealized_pnl ?? curVal - cost);
    if (size <= 0.001 || cost < 1) continue;

    if (curPrice <= 0.015 || (p.redeemable && curVal <= 0.05) || (p.end_date && p.end_date <= todayIso && curPrice <= 0.03)) {
      if (cost > curVal + 1) {
        danglingZero.push({
          title: p.title,
          outcome: p.outcome,
          costBasisUsd: r2(cost),
          currentPrice: Number(curPrice.toFixed(4)),
          missedWriteOffUsd: r2(cost - curVal),
          estTaxSavedUsd: r2((cost - curVal) * rate),
        });
      }
    } else if (unreal < -2 && curVal >= 0.5) {
      const loss = r2(Math.abs(unreal));
      harvestable.push({
        title: p.title,
        outcome: p.outcome,
        costBasisUsd: r2(cost),
        currentValueUsd: r2(curVal),
        harvestableLossUsd: loss,
        estTaxSavedUsd: r2(loss * rate),
        endDate: p.end_date || "2027+",
      });
    }
  }

  danglingZero.sort((a, b) => b.missedWriteOffUsd - a.missedWriteOffUsd);
  harvestable.sort((a, b) => b.harvestableLossUsd - a.harvestableLossUsd);

  const totalDanglingUsd = r2(danglingZero.reduce((s, x) => s + x.missedWriteOffUsd, 0));
  const totalHarvestUsd = r2(harvestable.reduce((s, x) => s + x.harvestableLossUsd, 0));
  const dec31 = new Date(`${year}-12-31T23:59:59Z`);
  const daysToDec31 = Math.max(0, Math.ceil((dec31.getTime() - Date.now()) / 86_400_000));

  return {
    address: clean,
    taxYear: year,
    bracketPct: bracket,
    daysToDec31,
    readOnly: true,
    recordsScanned: openPos.length + closedPos.length + activities.length,
    fifoRealizedPnlUsd: r2(fifoAct.netPnl + closedPnl),
    hifoRealizedPnlUsd: r2(hifoAct.netPnl + closedPnl),
    danglingZeroCount: danglingZero.length,
    danglingZeroMissedWriteOffUsd: totalDanglingUsd,
    harvestableOpenCount: harvestable.length,
    harvestableOpenLossUsd: totalHarvestUsd,
    combinedTaxSavingsAtBracketUsd: r2((totalDanglingUsd + totalHarvestUsd) * rate),
    unreported1099DaBasisRiskUsd: r2(fifoAct.basis + closedBasis),
    negRiskComplexity: {
      splits: fifoAct.splitCount,
      merges: fifoAct.mergeCount,
      negRiskPositions,
    },
    topDanglingZeroShares: danglingZero.slice(0, 5),
    topHarvestOpportunities: harvestable.slice(0, 5),
    upgradeExports: {
      webApp: LIVE_URL,
      starterPackUsd: 29,
      activeUnlimitedHifoUsd: 59,
      x402Endpoint: `${LIVE_URL}/api/x402/tax-audit?address=${clean}&year=${year}&bracket=${bracket}`,
      x402PriceUsd: 0.05,
      payToEvm: EVM_PAYTO,
    },
    disclaimer: "Informational tax calculation & Form 8949 formatting tool; not licensed CPA/legal advice.",
  };
}

// ---------------- CLI Mode ----------------
async function runCli(args) {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`PolyTax8949 MCP & CLI (100% Read-Only)
Usage:
  polytax-8949-mcp                          Run as MCP stdio server (Claude / Cursor / OpenClaw)
  polytax-8949-mcp --demo [--json]          Scan a live Polymarket leaderboard trader
  polytax-8949-mcp --wallet 0x... [--year 2026] [--bracket 32] [--json]
Web App & Form 8949 Exports ($29/$59): ${LIVE_URL}`);
    return;
  }

  const jsonOut = args.includes("--json");
  const getArg = (flag, fallback) => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
  };
  const year = Number(getArg("--year", 2026));
  const bracket = Number(getArg("--bracket", 32));

  let wallet = getArg("--wallet", "");
  if (args.includes("--demo") || !wallet) {
    const whale = await getDemoWhale();
    wallet = whale.address;
    if (!jsonOut) console.log(`Scanning live Polymarket leaderboard trader: ${whale.userName} (${wallet})\n`);
  }

  const report = await scanPolymarketWallet(wallet, { year, bracket });
  if (jsonOut) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`=== PolyTax8949 2026 Read-Only Tax Audit (${report.daysToDec31} days to Dec 31 cutoff) ===`);
  console.log(`Wallet:                 ${report.address} (${report.recordsScanned} live records)`);
  console.log(`Realized PnL (FIFO):    $${report.fifoRealizedPnlUsd.toLocaleString()}`);
  console.log(`Realized PnL (HIFO):    $${report.hifoRealizedPnlUsd.toLocaleString()}`);
  console.log(`Dangling $0 Losers:     $${report.danglingZeroMissedWriteOffUsd.toLocaleString()} (${report.danglingZeroCount} expired unredeemed positions)`);
  console.log(`Open Harvest Losses:    $${report.harvestableOpenLossUsd.toLocaleString()} (${report.harvestableOpenCount} underwater positions)`);
  console.log(`Est. Tax Saved (${bracket}%):   $${report.combinedTaxSavingsAtBracketUsd.toLocaleString()}`);
  console.log(`1099-DA Basis At Risk:  $${report.unreported1099DaBasisRiskUsd.toLocaleString()}`);
  console.log(`NegRisk Complexity:     ${report.negRiskComplexity.splits} splits / ${report.negRiskComplexity.merges} merges / ${report.negRiskComplexity.negRiskPositions} markets`);
  console.log(`\nExport IRS Form 8949, TurboTax, Koinly & Awaken CSVs ($29/$59 USDC/SOL): ${LIVE_URL}`);
  console.log(`Note: ${report.disclaimer}`);
}

// ---------------- Zero-Dep MCP JSON-RPC 2.0 Stdio Server ----------------
const TOOLS = [
  {
    name: "scan_polymarket_taxes",
    description:
      "100% read-only Polymarket 2026 tax scan via live Data API v2. Returns FIFO vs HIFO PnL, dangling $0 expired losing shares, Dec-31 tax-loss harvest opportunities, NegRisk split/merge flags, and IRS Form 1099-DA risk.",
    inputSchema: {
      type: "object",
      properties: {
        address: { type: "string", description: "Public Polymarket Polygon 0x wallet address" },
        year: { type: "number", default: 2026 },
        bracket: { type: "number", enum: [24, 32, 37], default: 32 },
      },
      required: ["address"],
    },
  },
  {
    name: "get_demo_whale_tax_audit",
    description:
      "Fetches a live active Polymarket leaderboard trader and runs a full read-only 2026 tax-loss harvest & dangling $0 share audit.",
    inputSchema: {
      type: "object",
      properties: {
        bracket: { type: "number", enum: [24, 32, 37], default: 32 },
      },
    },
  },
  {
    name: "get_x402_payment_info",
    description:
      "Returns machine-readable PayAI Base/Polygon USDC x402 payment requirements ($0.05/call) and IRS Form 8949 / Koinly CSV export upgrade URLs.",
    inputSchema: { type: "object", properties: {} },
  },
];

function sendRpc(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function handleMcpMessage(msg) {
  const { id, method, params } = msg;
  if (method === "notifications/initialized") return;

  if (method === "ping") {
    return sendRpc({ jsonrpc: "2.0", id, result: {} });
  }
  if (method === "initialize") {
    return sendRpc({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "polytax-8949-mcp", version: "1.0.0" },
      },
    });
  }
  if (method === "tools/list") {
    return sendRpc({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
  }
  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments || {};
    try {
      let data;
      if (name === "scan_polymarket_taxes") {
        data = await scanPolymarketWallet(args.address, { year: args.year || 2026, bracket: args.bracket || 32 });
      } else if (name === "get_demo_whale_tax_audit") {
        const whale = await getDemoWhale();
        data = { whale, audit: await scanPolymarketWallet(whale.address, { year: 2026, bracket: args.bracket || 32 }) };
      } else if (name === "get_x402_payment_info") {
        data = {
          webApp: LIVE_URL,
          facilitator: "https://facilitator.payai.network",
          x402Endpoint: `${LIVE_URL}/api/x402/tax-audit`,
          priceUsd: 0.05,
          networks: ["eip155:8453", "eip155:137"],
          payToEvm: EVM_PAYTO,
          payToSolana: SOL_PAYTO,
          packs: { starter_29: 29, active_59: 59, cpa_149: 149 },
        };
      } else {
        throw new Error(`Unknown tool: ${name}`);
      }
      return sendRpc({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] },
      });
    } catch (err) {
      return sendRpc({
        jsonrpc: "2.0",
        id,
        result: { isError: true, content: [{ type: "text", text: `Error: ${err.message}` }] },
      });
    }
  }
  if (id !== undefined) {
    sendRpc({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

const cliArgs = process.argv.slice(2);
if (cliArgs.length > 0) {
  runCli(cliArgs).catch((err) => {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  });
} else {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      handleMcpMessage(JSON.parse(trimmed));
    } catch {
      // ignore non-JSON line
    }
  });
}
