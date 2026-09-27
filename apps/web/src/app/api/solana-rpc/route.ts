import { NextResponse } from "next/server";
import {
  loadUpstreamUrl, MAX_RPC_REQUEST_BYTES, MAX_RPC_RESPONSE_BYTES,
  readLimitedText, RpcProxyError, sanitizeRpcResponse, validateLocalRequest,
  validateRpcRequest, verifyUpstreamNetwork,
} from "../../../lib/local-rpc-proxy.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CAPACITY = 40;
const REFILL_PER_SECOND = 4;
const MAX_IN_FLIGHT = 8;
let tokens = CAPACITY;
let lastRefill = Date.now();
let inFlight = 0;

function json(body: unknown, status: number, retryAfter?: string) {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      ...(retryAfter ? { "Retry-After": retryAfter } : {}),
    },
  });
}

function consumeCapacity(): void {
  const now = Date.now();
  tokens = Math.min(CAPACITY, tokens + (now - lastRefill) * REFILL_PER_SECOND / 1000);
  lastRefill = now;
  if (tokens < 1 || inFlight >= MAX_IN_FLIGHT) throw new RpcProxyError(429, "Local RPC proxy is busy. Retry shortly.");
  tokens -= 1;
  inFlight += 1;
}

export async function POST(request: Request) {
  let id: string | number | null = null;
  let acquired = false;
  try {
    validateLocalRequest(request);
    const raw = await readLimitedText(request.body, MAX_RPC_REQUEST_BYTES);
    let decoded: unknown;
    try { decoded = JSON.parse(raw); }
    catch { throw new RpcProxyError(400, "Malformed JSON-RPC request."); }
    const rpc = validateRpcRequest(decoded, process.env.NEXT_PUBLIC_PROGRAM_ID?.trim());
    id = rpc.id;
    consumeCapacity();
    acquired = true;
    const network = process.env.NEXT_PUBLIC_SOLANA_NETWORK || "devnet";
    const upstreamUrl = await loadUpstreamUrl(network);
    await verifyUpstreamNetwork(upstreamUrl, network);
    const upstream = await fetch(upstreamUrl, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(rpc), cache: "no-store", redirect: "error",
      signal: AbortSignal.timeout(rpc.method === "sendTransaction" ? 20_000 : 15_000),
    });
    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => undefined);
      return json({ jsonrpc: "2.0", id, error: { code: -32000, message: "RPC upstream unavailable." } },
        upstream.status === 429 ? 429 : 502, upstream.status === 429 ? "2" : undefined);
    }
    let payload: unknown;
    try { payload = JSON.parse(await readLimitedText(upstream.body, MAX_RPC_RESPONSE_BYTES)); }
    catch { return json({ jsonrpc: "2.0", id, error: { code: -32000, message: "RPC upstream response unavailable." } }, 502); }
    return json(sanitizeRpcResponse(payload, rpc, upstreamUrl), 200);
  } catch (error) {
    if (error instanceof RpcProxyError) {
      return json({ jsonrpc: "2.0", id, error: { code: -32600, message: error.message } },
        error.status, error.status === 429 ? "2" : undefined);
    }
    // Never put the private URL, API key, fetch error, or upstream body in a response.
    return json({ jsonrpc: "2.0", id, error: { code: -32000, message: "Local RPC proxy is unavailable." } }, 503);
  } finally {
    if (acquired) inFlight -= 1;
  }
}
