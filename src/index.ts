#!/usr/bin/env node
/**
 * praesentire-mcp — MCP server exposing Praesentire's bilingual financial
 * news sentiment API as Claude tools.
 *
 * Tools:
 *   - get_sentiment           Aggregate sentiment for one ticker
 *   - get_sentiment_batch     Sentiment for up to 50 tickers in one call
 *   - compare_languages       English vs Chinese sentiment + divergence
 *
 * Env:
 *   PRAESENTIRE_API_KEY  (required)  pr_xxx... from https://praesentire.com/dashboard
 *   PRAESENTIRE_BASE_URL (optional)  defaults to https://praesentire.com/api/v1
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ErrorCode,
} from "@modelcontextprotocol/sdk/types.js";

const BASE_URL =
  (process.env.PRAESENTIRE_BASE_URL ?? "https://praesentire.com/api/v1").replace(/\/+$/, "");
const API_KEY = process.env.PRAESENTIRE_API_KEY?.trim();

if (!API_KEY) {
  console.error(
    "ERROR: PRAESENTIRE_API_KEY environment variable is required.\n" +
      "Get a free key at https://praesentire.com/signup (100 req/day, no card)."
  );
  process.exit(1);
}

// ---------------------------------------------------------------------------
// HTTP helper — wraps fetch with our auth + LLM-friendly error messages
// ---------------------------------------------------------------------------
async function callApi(
  path: string,
  init: RequestInit = {}
): Promise<unknown> {
  const url = `${BASE_URL}${path.startsWith("/") ? path : "/" + path}`;

  let resp: Response;
  try {
    resp = await fetch(url, {
      ...init,
      headers: {
        "X-API-Key": API_KEY!,
        "Content-Type": "application/json",
        "User-Agent": "praesentire-mcp/0.1.0",
        ...(init.headers || {}),
      },
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new McpError(
      ErrorCode.InternalError,
      `Could not reach Praesentire API (${msg}). Is the network OK?`
    );
  }

  const text = await resp.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* leave as raw text */
  }

  if (!resp.ok) {
    const detail =
      (body && typeof body === "object" && "detail" in body
        ? (body as { detail: unknown }).detail
        : text) || `HTTP ${resp.status}`;
    if (resp.status === 401) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        `Praesentire API key invalid or revoked. ` +
          `Create a new one at https://praesentire.com/dashboard and update PRAESENTIRE_API_KEY.`
      );
    }
    if (resp.status === 429) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        `Praesentire rate limit hit: ${detail}. ` +
          `Upgrade your plan at https://praesentire.com/pricing or wait for the daily window to reset.`
      );
    }
    if (resp.status === 400) {
      throw new McpError(ErrorCode.InvalidParams, String(detail));
    }
    throw new McpError(
      ErrorCode.InternalError,
      `Praesentire API error ${resp.status}: ${detail}`
    );
  }
  return body;
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------
const TOOLS = [
  {
    name: "get_sentiment",
    description:
      "Get aggregated financial news sentiment for a single stock ticker over a rolling time window. " +
      "Returns an -1 to +1 average score, confidence, article count, bullish/neutral/bearish distribution, " +
      "and up to 3 latest articles with one-line rationale each. " +
      "Sources: Reuters, Bloomberg, Yahoo Finance (English) + 經濟日報, 工商時報, Anue 鉅亨 (Traditional Chinese). " +
      "Useful for: gauging market mood before opening a position, monitoring sentiment shifts post-earnings, " +
      "explaining unusual price moves with news context.",
    inputSchema: {
      type: "object",
      properties: {
        ticker: {
          type: "string",
          description:
            "Stock ticker symbol (e.g. NVDA, TSM, AAPL). 1-10 letters, case-insensitive. " +
            "Coverage skews to US large-caps and Taiwan-listed semis.",
        },
        window_hours: {
          type: "number",
          description: "Rolling time window in hours. Default 24, max 168 (7 days).",
          default: 24,
          minimum: 1,
          maximum: 168,
        },
      },
      required: ["ticker"],
    },
  },
  {
    name: "get_sentiment_batch",
    description:
      "Get sentiment for multiple tickers in one call. More efficient than calling get_sentiment N times " +
      "when you have a watchlist. Each ticker counts as one request against the daily rate limit " +
      "(so 10 tickers = 10 requests billed). latest_3 articles are omitted from each result to keep " +
      "the response small — call get_sentiment for the full payload on any specific ticker.",
    inputSchema: {
      type: "object",
      properties: {
        tickers: {
          type: "array",
          items: { type: "string" },
          description:
            "List of ticker symbols. 1-50 tickers per call. Example: " +
            "['NVDA', 'AMD', 'TSM', 'AVGO']",
          minItems: 1,
          maxItems: 50,
        },
        window_hours: {
          type: "number",
          description: "Rolling time window in hours. Default 24, max 168.",
          default: 24,
          minimum: 1,
          maximum: 168,
        },
      },
      required: ["tickers"],
    },
  },
  {
    name: "compare_languages",
    description:
      "Compare English vs Traditional Chinese news sentiment for a ticker side-by-side, plus a divergence score. " +
      "Designed for cross-market arbitrage signal detection — US press (Reuters/Bloomberg) often leads " +
      "Taiwan/Asia press by hours. A large divergence (|divergence| > 0.3) often precedes mood shifts on " +
      "Asia-listed semis or US names with strong TW supply chain exposure. " +
      "Returns: english + chinese aggregates (article_count, average_score, confidence, distribution) " +
      "and `divergence` = english.average_score - chinese.average_score. " +
      "Positive divergence = English more bullish; negative = Chinese more bullish.",
    inputSchema: {
      type: "object",
      properties: {
        ticker: {
          type: "string",
          description:
            "Stock ticker symbol. Most useful for: Taiwan-listed names (TSMC, 2330.TW, 聯發科), " +
            "US semis with Asia supply chain (NVDA, AMD, AVGO, ASML), " +
            "and dual-listed ADRs.",
        },
        window_hours: {
          type: "number",
          description: "Rolling time window in hours. Default 24, max 168.",
          default: 24,
          minimum: 1,
          maximum: 168,
        },
      },
      required: ["ticker"],
    },
  },
];

// ---------------------------------------------------------------------------
// Server setup
// ---------------------------------------------------------------------------
const server = new Server(
  { name: "praesentire-mcp", version: "0.1.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const a = (args ?? {}) as Record<string, unknown>;

  if (name === "get_sentiment") {
    const ticker = String(a.ticker ?? "").trim();
    if (!ticker) {
      throw new McpError(ErrorCode.InvalidParams, "ticker is required");
    }
    const window = Number(a.window_hours ?? 24);
    const json = await callApi(
      `/sentiment/${encodeURIComponent(ticker)}?window=${window}`
    );
    return { content: [{ type: "text", text: JSON.stringify(json, null, 2) }] };
  }

  if (name === "get_sentiment_batch") {
    const tickers = Array.isArray(a.tickers) ? (a.tickers as unknown[]) : [];
    if (tickers.length === 0) {
      throw new McpError(
        ErrorCode.InvalidParams,
        "tickers must be a non-empty array"
      );
    }
    const window = Number(a.window_hours ?? 24);
    const json = await callApi("/sentiment/batch", {
      method: "POST",
      body: JSON.stringify({
        tickers: tickers.map((t) => String(t).trim()).filter(Boolean),
        window,
      }),
    });
    return { content: [{ type: "text", text: JSON.stringify(json, null, 2) }] };
  }

  if (name === "compare_languages") {
    const ticker = String(a.ticker ?? "").trim();
    if (!ticker) {
      throw new McpError(ErrorCode.InvalidParams, "ticker is required");
    }
    const window = Number(a.window_hours ?? 24);
    const json = await callApi(
      `/sentiment/${encodeURIComponent(ticker)}/compare-languages?window=${window}`
    );
    return { content: [{ type: "text", text: JSON.stringify(json, null, 2) }] };
  }

  throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
const transport = new StdioServerTransport();
await server.connect(transport);
console.error("Praesentire MCP server connected (stdio)");
