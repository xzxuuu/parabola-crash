import { readFile, stat } from "node:fs/promises";
import path from "node:path";

// This proxy is for the local Devnet demo. Keep the upstream URL on the server.
const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const MAINNET_GENESIS_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
export const MAX_RPC_REQUEST_BYTES = 64 * 1024;
export const MAX_RPC_RESPONSE_BYTES = 2 * 1024 * 1024;

const ALLOWED_METHODS = new Set([
  "getAccountInfo", "getBalance", "getBlockHeight", "getGenesisHash",
  "getLatestBlockhash", "getMinimumBalanceForRentExemption",
  "getMultipleAccounts", "getProgramAccounts", "getSignatureStatuses",
  "getSlot", "sendTransaction",
]);

export type RpcRequest = {
  jsonrpc: "2.0";
  id: string | number;
  method: string;
  params: unknown[];
};

export class RpcProxyError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function limitedList(value: unknown, max: number): boolean {
  return Array.isArray(value) && value.length > 0 && value.length <= max;
}

export function validateRpcRequest(value: unknown, configuredProgramId: string | undefined): RpcRequest {
  const body = record(value);
  if (!body || body.jsonrpc !== "2.0" || typeof body.method !== "string" || !ALLOWED_METHODS.has(body.method) ||
    !(typeof body.id === "string" && body.id.length > 0 && body.id.length <= 64 ||
      typeof body.id === "number" && Number.isSafeInteger(body.id)) ||
    (body.params !== undefined && (!Array.isArray(body.params) || body.params.length > 10))) {
    throw new RpcProxyError(400, "Invalid or unsupported JSON-RPC request.");
  }
  const params = body.params === undefined ? [] : body.params as unknown[];
  if (body.method === "getMultipleAccounts" && !limitedList(params[0], 20)) {
    throw new RpcProxyError(400, "Too many accounts requested.");
  }
  if (body.method === "getSignatureStatuses" && !limitedList(params[0], 20)) {
    throw new RpcProxyError(400, "Too many signatures requested.");
  }
  if (body.method === "getProgramAccounts") {
    const config = record(params[1]);
    const filters = config?.filters;
    const entries = Array.isArray(filters) ? filters.map(record) : [];
    const hasSize = (size: number) => entries.some((entry) => entry?.dataSize === size);
    const hasKey = (offset: number) => entries.some((entry) => {
      const memcmp = record(entry?.memcmp);
      return memcmp?.offset === offset && typeof memcmp.bytes === "string" &&
        /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(memcmp.bytes);
    });
    const ownerScan = (hasSize(122) || hasSize(186) || hasSize(298)) && hasKey(40);
    const v4AwardScan = hasSize(202) && hasKey(104) &&
      config?.commitment === "finalized" && config.withContext === true;
    if (!configuredProgramId || params[0] !== configuredProgramId ||
        !(ownerScan || v4AwardScan)) {
      throw new RpcProxyError(400, "Program account scan must be bounded to this app's owner or referrer accounts.");
    }
  }
  if (body.method === "sendTransaction") {
    const options = record(params[1]);
    if (typeof params[0] !== "string" || params[0].length > 2500 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(params[0]) || !options ||
      options.encoding !== "base64" || options.skipPreflight === true ||
      (options.maxRetries !== undefined && (!Number.isSafeInteger(options.maxRetries) ||
        (options.maxRetries as number) > 2 || (options.maxRetries as number) < 0))) {
      throw new RpcProxyError(400, "Invalid signed transaction request.");
    }
  }
  return { jsonrpc: "2.0", id: body.id as string | number, method: body.method, params };
}

export function validateLocalRequest(request: Request): void {
  const url = new URL(request.url);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    request.headers.get("host") !== url.host ||
    request.headers.get("origin") !== url.origin ||
    request.headers.get("sec-fetch-site") === "cross-site") {
    throw new RpcProxyError(403, "RPC proxy is available only from this local site.");
  }
  if (!/^application\/json(?:\s*;.*)?$/i.test(request.headers.get("content-type") || "")) {
    throw new RpcProxyError(415, "JSON content type required.");
  }
  const declaredLength = request.headers.get("content-length");
  if (declaredLength && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > MAX_RPC_REQUEST_BYTES)) {
    throw new RpcProxyError(413, "RPC request is too large.");
  }
}

export async function readLimitedText(stream: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let result = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new RpcProxyError(413, "RPC message is too large.");
      result += decoder.decode(value, { stream: true });
    }
    return result + decoder.decode();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

async function privateUrlFromDisk(): Promise<string> {
  // npm workspaces run web scripts from apps/web; direct root runs use the first path.
  const candidates = [
    path.resolve(process.cwd(), "target/devnet/private-rpc-url.txt"),
    path.resolve(process.cwd(), "../../target/devnet/private-rpc-url.txt"),
  ];
  for (const candidate of candidates) {
    try {
      const info = await stat(candidate);
      if (!info.isFile() || (info.mode & 0o077) !== 0 || (info.mode & 0o400) === 0 ||
        (typeof process.getuid === "function" && info.uid !== process.getuid())) {
        throw new Error("Private RPC URL file must be owner-readable only.");
      }
      const lines = (await readFile(candidate, "utf8")).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      if (lines.length !== 1) throw new Error("Private RPC URL file must contain one URL.");
      return lines[0];
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  throw new Error("Private RPC URL file is unavailable.");
}

export async function loadUpstreamUrl(network: string): Promise<URL> {
  let raw = process.env.SOLANA_RPC_URL;
  if (!raw) raw = await privateUrlFromDisk();
  raw = raw.trim();
  if (raw.length === 0 || raw.length > 2048 || /[\r\n]/.test(raw)) throw new Error("Invalid private RPC URL configuration.");
  let url: URL;
  try { url = new URL(raw); }
  catch { throw new Error("Invalid private RPC URL configuration."); }
  if (url.username || url.password || url.hash) throw new Error("Invalid private RPC URL configuration.");
  if (network === "devnet") {
    if (url.protocol !== "https:" || url.port ||
      !["devnet.helius-rpc.com", "api.devnet.solana.com"].includes(url.hostname)) {
      throw new Error("Devnet RPC must use an approved HTTPS Devnet host.");
    }
    if (url.pathname !== "/" || (url.hostname === "devnet.helius-rpc.com"
      ? url.searchParams.size !== 1 || !url.searchParams.get("api-key") ||
        [...url.searchParams.keys()][0] !== "api-key"
      : url.search !== "")) {
      throw new Error("Devnet RPC URL has an unsupported path or query.");
    }
  } else if (network === "localnet") {
    if (!(["http:", "https:"].includes(url.protocol) &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
      throw new Error("Localnet RPC must use a loopback host.");
    }
  } else {
    throw new Error("The local RPC proxy supports Devnet and localnet only.");
  }
  return url;
}

type Verification = { key: string; expiresAt: number; promise: Promise<void> };
let verification: Verification | null = null;

export async function verifyUpstreamNetwork(url: URL, network: string): Promise<void> {
  const key = `${network}:${url.href}`;
  if (verification?.key === key && verification.expiresAt > Date.now()) return verification.promise;
  const promise = (async () => {
    const response = await fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "network-check", method: "getGenesisHash" }),
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) throw new Error("RPC network check failed.");
    const payload = record(JSON.parse(await readLimitedText(response.body, 4096)));
    const genesisHash = payload?.result;
    if (network === "devnet" ? genesisHash !== DEVNET_GENESIS_HASH :
      typeof genesisHash !== "string" || genesisHash === DEVNET_GENESIS_HASH || genesisHash === MAINNET_GENESIS_HASH) {
      throw new Error("RPC network does not match the configured cluster.");
    }
  })();
  verification = { key, expiresAt: Date.now() + 60_000, promise };
  try { await promise; }
  catch (error) {
    if (verification?.promise === promise) verification = null;
    throw error;
  }
}

export function sanitizeRpcResponse(value: unknown, request: RpcRequest, upstreamUrl: URL): Record<string, unknown> {
  const response = record(value);
  if (!response || response.jsonrpc !== "2.0" || response.id !== request.id ||
    !(Object.hasOwn(response, "result") || Object.hasOwn(response, "error"))) {
    throw new Error("Invalid upstream RPC response.");
  }
  const secrets = new Set([upstreamUrl.href, ...upstreamUrl.searchParams.values()]
    .flatMap((secret) => [secret, encodeURIComponent(secret)])
    .filter((secret) => secret.length >= 8));
  // Preserve Solana preflight logs and error codes while preventing reflected keys.
  let encoded = JSON.stringify(response);
  for (const secret of secrets) encoded = encoded.replaceAll(secret, "[redacted]");
  return JSON.parse(encoded) as Record<string, unknown>;
}
