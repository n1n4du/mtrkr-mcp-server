import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  fetchMtrkr,
  fetchMtrkrPost,
  toolResult,
  resolveAddress,
  ADDRESS_OR_NAME_RE,
  ADDRESS_RE,
  COMPANION_POST_TIMEOUT_MS,
  isMtrkrError,
} from "../utils/fetch.js";

const WHICH_WAVE = z.enum(["current", "last_completed"]);

const pointsSchema = z.object({
  totalPoints: z.number().nonnegative(),
  breakdown: z.record(z.string(), z.number()).optional(),
});

type WhichWave = z.infer<typeof WHICH_WAVE>;

/**
 * Merge wave selectors the same way as MTRKR `mergeWaveBody` (numeric `wave`
 * string overrides into waveId; aliases become whichWave).
 */
function mergeCompanionWaveFields(
  waveIdIn?: number,
  whichIn?: WhichWave,
  waveField?: string | number,
): { waveId?: number; whichWave?: WhichWave } {
  let waveId = waveIdIn;
  let whichWave = whichIn;
  if (waveField !== undefined && waveField !== "") {
    const w =
      typeof waveField === "number" ? String(waveField) : String(waveField).trim();
    const lower = w.toLowerCase();
    if (lower === "last_completed") {
      whichWave = "last_completed";
    } else if (lower === "current") {
      whichWave = "current";
    } else if (/^-?\d+$/.test(w)) {
      waveId = parseInt(w, 10);
    }
  }
  return { waveId, whichWave };
}

function companionGetQuery(merged: {
  waveId?: number;
  whichWave?: WhichWave;
}): string {
  const p = new URLSearchParams();
  if (merged.waveId !== undefined) {
    p.set("wave", String(merged.waveId));
  } else if (merged.whichWave) {
    p.set("whichWave", merged.whichWave);
  }
  return p.toString();
}

async function resolveUniqueWallets(
  inputs: string[],
): Promise<string[] | { error: string; path: string }> {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of inputs) {
    const trimmed = raw.trim();
    if (!ADDRESS_OR_NAME_RE.test(trimmed)) {
      return {
        error: `Invalid wallet or .mega name: "${raw}"`,
        path: "companion/compare",
      };
    }
    const a = await resolveAddress(trimmed);
    if (typeof a !== "string") return a;
    const k = a.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(a);
  }
  if (out.length === 0) {
    return {
      error: "No valid unique addresses after resolution",
      path: "companion/compare",
    };
  }
  if (out.length > 5) {
    return {
      error: "Too many unique addresses after deduplication (max 5)",
      path: "companion/compare",
    };
  }
  return out;
}

async function normalizePointsByAddress(
  map: Record<string, z.infer<typeof pointsSchema>> | undefined,
): Promise<
  | Record<string, z.infer<typeof pointsSchema>>
  | undefined
  | { error: string; path: string }
> {
  if (!map) return undefined;
  const out: Record<string, z.infer<typeof pointsSchema>> = {};
  for (const [k, v] of Object.entries(map)) {
    const keyTrim = k.trim();
    if (ADDRESS_RE.test(keyTrim)) {
      out[keyTrim] = v;
      continue;
    }
    if (ADDRESS_OR_NAME_RE.test(keyTrim)) {
      const r = await resolveAddress(keyTrim);
      if (typeof r !== "string") return r;
      out[r] = v;
      continue;
    }
    return {
      error: `pointsByAddress key must be 0x address or .mega name, got: "${k}"`,
      path: "companion/compare",
    };
  }
  return out;
}

const companionDisclaimer =
  "Wallet transaction analytics: focused on the MegaETH Terminal bonus campaign as a wave-to-wave companion (latest interactions per selected wave, coaching-style output)—not official campaign scoring. MTRKR + Blockscout; campaign waves use explicit startDate/endDate in config (e.g. wave 1: 2026-04-28–2026-05-05). API still labels responses with wave* field names. " +
  "strategyProfile is heuristic, not official bonus math. " +
  "Analyzer API v2026.04+: EOAs that received native ETH or ERC-20 from the primary wallet in the pre-period funding lookback appear in linkedWallets; their outbound txs in that window merge into totals, token flow attribution, timeline, and waveTransactionLedger (each row has originWallet; waveTransactionLedgerMeta.linkedWalletsMerged). " +
  "In currentWave, waveTransactionLedger lists each outbound tx in the period (newest-first cap in meta): action, summary, swaps/bridges/transfers via decoder, plus terminalAppKey when `to` matches a tracked app contract. " +
  "outboundTxCountInWave counts all merged outbound txs in the window; terminalMatchedOutboundTxCount / usedApps are tracked-contract attribution only. ";

export default function registerCompanionTools(server: McpServer): void {
  server.tool(
    "mtrkr_companion_get",
    companionDisclaimer +
      "GET snapshot for one wallet: usage vs tracked apps in the selected **Terminal wave** from campaign config, " +
      "timeline, token flows, coaching text, and waveResolved meta. " +
      "Period selection: optional `wave` string (e.g. last_completed, current, or numeric id like 005), " +
      "optional `whichWave`, optional `waveId`. Resolves .mega names. " +
      "Does not accept user `points` — use mtrkr_companion_analyze for pointsAlignment.",
    {
      address: z
        .string()
        .regex(ADDRESS_OR_NAME_RE)
        .describe("Wallet 0x address or .mega name"),
      wave: z
        .string()
        .optional()
        .describe(
          "Period selector: last_completed | current | numeric wave id (Terminal campaign calendar)",
        ),
      waveId: z
        .number()
        .int()
        .optional()
        .describe("Numeric period id (API field `waveId`; merged with `wave` string if both set)"),
      whichWave: WHICH_WAVE.optional().describe(
        "Pick current or last completed Terminal wave when not using numeric wave id",
      ),
    },
    async ({ address: input, wave, waveId, whichWave }) => {
      const resolved = await resolveAddress(input.trim());
      if (typeof resolved !== "string") return toolResult(resolved);

      const merged = mergeCompanionWaveFields(waveId, whichWave, wave);
      const q = companionGetQuery(merged);
      const path =
        `/api/v1/companion/${encodeURIComponent(resolved)}` +
        (q ? `?${q}` : "");
      const data = await fetchMtrkr(path);
      return toolResult(data);
    },
  );

  server.tool(
    "mtrkr_companion_analyze",
    companionDisclaimer +
      "POST analyze: same analytics payload as GET, with optional `points` (total + per-app breakdown). " +
      "When points are supplied and currentWave exists, response may include pointsAlignment with tx-share " +
      "estimates and API disclaimers. Numbers you pass in `points` are user-asserted, not verified on-chain.",
    {
      address: z
        .string()
        .regex(ADDRESS_OR_NAME_RE)
        .describe("Wallet 0x address or .mega name"),
      wave: z.union([z.string(), z.number()]).optional(),
      waveId: z.number().int().optional(),
      whichWave: WHICH_WAVE.optional(),
      points: pointsSchema.optional(),
    },
    async ({ address: input, wave, waveId, whichWave, points }) => {
      const resolved = await resolveAddress(input.trim());
      if (typeof resolved !== "string") return toolResult(resolved);

      const body: Record<string, unknown> = { address: resolved };
      if (wave !== undefined) body.wave = wave;
      if (waveId !== undefined) body.waveId = waveId;
      if (whichWave !== undefined) body.whichWave = whichWave;
      if (points !== undefined) body.points = points;

      const data = await fetchMtrkrPost(
        "/api/v1/companion/analyze",
        body,
        { timeoutMs: COMPANION_POST_TIMEOUT_MS },
      );
      return toolResult(data);
    },
  );

  server.tool(
    "mtrkr_companion_compare",
    companionDisclaimer +
      "POST compare: same **Terminal wave** selection for up to 5 unique wallets (deduped after .mega resolution). " +
      "Optional pointsByAddress maps 0x or .mega keys to user-asserted points — alignment is estimates only.",
    {
      addresses: z
        .array(z.string().min(1))
        .min(1)
        .max(5)
        .describe("Up to 5 wallets (0x or .mega); list is deduped after name resolution"),
      wave: z.union([z.string(), z.number()]).optional(),
      waveId: z.number().int().optional(),
      whichWave: WHICH_WAVE.optional(),
      pointsByAddress: z
        .record(z.string(), pointsSchema)
        .optional()
        .describe(
          "Optional map of wallet (0x or .mega) to { totalPoints, breakdown? }",
        ),
    },
    async ({ addresses, wave, waveId, whichWave, pointsByAddress }) => {
      const wallets = await resolveUniqueWallets(addresses);
      if (!Array.isArray(wallets)) return toolResult(wallets);

      const normalizedPoints = await normalizePointsByAddress(pointsByAddress);
      if (isMtrkrError(normalizedPoints)) {
        return toolResult(normalizedPoints);
      }

      const body: Record<string, unknown> = {
        addresses: wallets,
      };
      if (wave !== undefined) body.wave = wave;
      if (waveId !== undefined) body.waveId = waveId;
      if (whichWave !== undefined) body.whichWave = whichWave;
      if (normalizedPoints !== undefined) {
        body.pointsByAddress = normalizedPoints;
      }

      const data = await fetchMtrkrPost(
        "/api/v1/companion/compare",
        body,
        { timeoutMs: COMPANION_POST_TIMEOUT_MS },
      );
      return toolResult(data);
    },
  );
}
