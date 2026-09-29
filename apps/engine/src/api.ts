import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { BankrollRpcRateLimitedError, type BankrollSnapshot } from "./bankroll.ts";
import { ReferralError, type ReferralService } from "./referrals.ts";
import type { ReferralCampaignService } from "./referral-campaign.ts";
import { PlayRelayError, type PlayRelay, type PlayRelayCapabilities } from "./play-relay.ts";
import type { V4PreparedCashout, V4CashoutAttemptStatus,
  V4CashoutCapabilities }
  from "./referral-v4-cashout-ticket-pool.ts";
import type { V4CashoutSendResult }
  from "./referral-v4-cashout-retry.ts";
import { V4PlacementInputError, type V4PlacementAttemptStatus,
  type V4PlacementRequest }
  from "./referral-v4-placement-ingress.ts";
import type { V4SponsorSendResult }
  from "./referral-v4-sponsor-sender.ts";
import type { EngineStore, RoundRecord } from "./store.ts";

export interface VaultSnapshot {
  address: string;
  nextSeedCommitment: string;
  activeRoundId: string | null;
  vaultLamports: string;
  shareSupply: string;
  stakerNavLamports?: string;
  operatorBondLamports?: string;
  paused?: boolean;
  chainRequiresRotation?: boolean;
  settlementBacklogBets?: string;
  settlementRoundId?: string | null;
  nextRoundEarliestSlot?: string | null;
  totalBetLamports?: string;
  lockedExposureLamports?: string;
  slot: string;
}

export interface PublicRound {
  id: string;
  phase: Exclude<RoundRecord["phase"], "prepared">;
  commitment: string;
  roundAddress: string | null;
  chainAnchor: string;
  chainIndex: number;
  startSlot: string | null;
  endSlot: string | null;
  entropySlotHash: string | null;
  openSignature: string | null;
  entropySignature: string | null;
  revealSignature: string | null;
  serverSeed: string | null;
  crashMultiplierBps: number | null;
  revealedAt: number | null;
  onChain: true;
  settlementComplete: boolean;
}

export interface EngineSnapshot {
  status: "ok" | "degraded";
  serverTime: string;
  currentSlot: string | null;
  round: PublicRound | null;
  multiplierBps: number | null;
  settlementBacklogBets?: string;
  settlementRoundId?: string | null;
  nextRoundEarliestSlot?: string | null;
  error?: string;
}

export interface ApiState {
  snapshot(): EngineSnapshot;
  vault(): Promise<VaultSnapshot>;
}

export interface BankrollMetricsSource {
  snapshot(): Promise<BankrollSnapshot>;
}

/** Inject only after the coordinated V4 deployment and release review. The
 * normal V2 engine does not construct or pass this gateway. */
export interface V4CashoutGateway {
  capabilities(): V4CashoutCapabilities;
  offer(placementKey: string, roundId: bigint,
    delegateSignedTransaction: Uint8Array): Promise<V4PreparedCashout>;
  click(placementKey: string, nonce: string,
    delegateSignatureBase64url: string): Promise<V4CashoutSendResult>;
  status(placementKey: string): V4CashoutAttemptStatus;
}

/** Supplied only with the matching V4 cashout gateway after coordinated
 * deployment. The live V2 engine never constructs this interface. */
export interface V4PlacementGateway {
  capabilities(): V4CashoutCapabilities;
  submit(request: V4PlacementRequest): Promise<V4SponsorSendResult>;
  status(owner: string, roundId: string): V4PlacementAttemptStatus;
}

/** A slow RPC proof must not outlive the browser request. The caller retains
 * the original promise, which is still observed after the HTTP reply. */
export async function awaitPlacementOrProcessing<T>(pending: Promise<T>,
  waitMs: number): Promise<{ kind: "result"; value: T } | { kind: "processing" }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending.then((value) => ({ kind: "result" as const, value })),
      new Promise<{ kind: "processing" }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "processing" }), waitMs);
      }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
}

function safeErrorClass(error: unknown): string {
  try {
    const name = error instanceof Error ? error.name : "";
    if (typeof name !== "string") return "unknown";
    switch (name) {
      case "Error": return "Error";
      case "TypeError": return "TypeError";
      case "AbortError": return "AbortError";
      case "TimeoutError": return "TimeoutError";
      case "FetchError": return "FetchError";
      case "SolanaJSONRPCError": return "SolanaJSONRPCError";
      default: return "unknown";
    }
  } catch { return "unknown"; }
}

// Values originate only from these static policy labels, never the provider's
// message. A provider can spoof a policy failure, but cannot inject log data.
const knownV4QuoteFailures = new Map<string, string>(([
  ["V4 unbound dual-RPC quote:", [
    "post-floor provider tip is stale or disagrees",
    "wager or blockhash cutoff advanced during the finalized floor proof",
    "signed blockhash expired or validity is stale during the finalized floor proof",
    "post-floor validity reached the wager cutoff",
    "wager or blockhash is too near its cutoff",
  ]],
  ["V4 dual-RPC quote:", [
    "post-floor RPC tip is stale or disagrees",
    "placement or blockhash cutoff advanced during the finalized floor proof",
    "signed blockhash expired or validity is stale during the finalized floor proof",
    "post-floor validity reached the placement cutoff",
    "placement or blockhash is too near its cutoff",
  ]],
  ["V4 cashout quote:", [
    "post-floor RPC tips are stale or disagree",
    "cashout cutoff advanced while proving the finalized floor",
    "signed blockhash expired during the finalized floor proof",
    "cashout cutoff advanced during signed blockhash validity",
    "cashout or blockhash is too near its cutoff",
  ]],
] as const).flatMap(([prefix, reasons]) => reasons.map((reason) =>
  [`${prefix} ${reason}`, reason] as const)));

function logV4AdmissionFailure(label: "V4 placement admission" | "V4 cashout ticket",
  error: unknown): void {
  let policy: string | undefined;
  try {
    const message = error instanceof Error ? error.message : undefined;
    if (typeof message === "string") policy = knownV4QuoteFailures.get(message);
  } catch { /* Provider getters have no diagnostic authority. */ }
  try {
    process.stderr.write(`${label}: ${policy ?? safeErrorClass(error)}\n`);
  } catch { /* Logging cannot change the HTTP result or reject a late observer. */ }
}

function logV4PlacementAdmission(error: unknown): void {
  logV4AdmissionFailure("V4 placement admission", error);
}

class V4CashoutHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function publicRound(round: RoundRecord | null): PublicRound | null {
  if (!round || round.phase === "prepared") return null;
  const revealed = round.phase === "revealed";
  return {
    id: round.id,
    phase: round.phase,
    commitment: round.commitment,
    roundAddress: round.roundAddress,
    chainAnchor: round.chainAnchor,
    chainIndex: round.chainIndex,
    startSlot: round.startSlot,
    endSlot: round.endSlot,
    entropySlotHash: round.entropySlotHash,
    openSignature: round.openSignature,
    entropySignature: round.entropySignature,
    revealSignature: round.revealSignature,
    serverSeed: revealed ? round.seedHex : null,
    crashMultiplierBps: revealed ? round.crashMultiplierBps : null,
    revealedAt: revealed ? round.revealedAt : null,
    onChain: true,
    settlementComplete: round.settlementComplete,
  };
}

function json(response: ServerResponse, status: number, data: unknown) {
  const body = JSON.stringify(data);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

function allowedOrigin(origin: string | undefined, origins: Set<string>): boolean {
  return !origin || origins.has(origin);
}

export class EngineApi {
  private readonly store: EngineStore;
  private readonly state: ApiState;
  private readonly bankroll: BankrollMetricsSource | null;
  private readonly referrals: ReferralService | null;
  private readonly referralCampaign: { service: ReferralCampaignService; id: string } | null;
  private readonly playRelay: PlayRelay | null;
  private readonly v4Cashout: V4CashoutGateway | null;
  private readonly v4Placement: V4PlacementGateway | null;
  private readonly v4UnboundPlacement: V4PlacementGateway | null;
  private readonly playIdentity: Pick<PlayRelayCapabilities, "programId" | "genesisHash">;
  private readonly referralBindingEnabled: boolean;
  private readonly http;
  private readonly sockets: WebSocketServer;
  private readonly origins: Set<string>;
  private sequence = 0;
  private heartbeat: NodeJS.Timeout | null = null;
  private firstViewerHandler: () => void = () => {};
  private readonly referralRate = new Map<string, { resetAt: number; count: number }>();
  private readonly playRate = new Map<string, { resetAt: number; count: number }>();
  private readonly v4Rate = new Map<string, { resetAt: number; count: number }>();

  constructor(store: EngineStore, state: ApiState, allowedOrigins: string[], bankroll: BankrollMetricsSource | null = null,
    referrals: ReferralService | null = null, playRelay: PlayRelay | null = null,
    playIdentity: Pick<PlayRelayCapabilities, "programId" | "genesisHash"> = { programId: "", genesisHash: "" },
    referralCampaign: { service: ReferralCampaignService; id: string } | null = null,
    referralBindingEnabled = false,
    v4Cashout: V4CashoutGateway | null = null,
    v4Placement: V4PlacementGateway | null = null,
    v4UnboundPlacement: V4PlacementGateway | null = null) {
    if (v4Cashout) {
      const capability = v4Cashout.capabilities();
      if (capability.version !== 4 || capability.enabled !== true ||
          !playIdentity.programId || !playIdentity.genesisHash ||
          capability.programId !== playIdentity.programId ||
          capability.genesisHash !== playIdentity.genesisHash) {
        throw new Error("V4 cashout gateway differs from the engine deployment");
      }
    }
    if (v4Placement) {
      const placement = v4Placement.capabilities();
      const cashout = v4Cashout?.capabilities();
      if (!cashout || ["programId", "genesisHash", "sponsor",
        "programDataSha256", "idlSha256"].some((key) =>
          placement[key as keyof V4CashoutCapabilities] !==
            cashout[key as keyof V4CashoutCapabilities]) ||
          placement.version !== 4 || placement.enabled !== true) {
        throw new Error("V4 placement and cashout gateways differ");
      }
    }
    if (v4UnboundPlacement) {
      const placement = v4UnboundPlacement.capabilities();
      const cashout = v4Cashout?.capabilities();
      if (!cashout || ["programId", "genesisHash", "sponsor",
        "programDataSha256", "idlSha256"].some((key) =>
          placement[key as keyof V4CashoutCapabilities] !==
            cashout[key as keyof V4CashoutCapabilities]) ||
          placement.version !== 4 || placement.enabled !== true) {
        throw new Error("V4 unbound placement and cashout gateways differ");
      }
    }
    this.store = store;
    this.state = state;
    this.bankroll = bankroll;
    this.referrals = referrals;
    this.referralCampaign = referralCampaign;
    this.playRelay = playRelay;
    this.v4Cashout = v4Cashout;
    this.v4Placement = v4Placement;
    this.v4UnboundPlacement = v4UnboundPlacement;
    this.playIdentity = playIdentity;
    this.referralBindingEnabled = referralBindingEnabled && referrals !== null;
    this.origins = new Set(allowedOrigins);
    this.http = createServer((request, response) => void this.handleHttp(request, response));
    this.sockets = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
    this.http.on("upgrade", (request, socket, head) => {
      let path: string;
      try { path = new URL(request.url ?? "/", "http://localhost").pathname; }
      catch { socket.destroy(); return; }
      if (path !== "/ws" || !allowedOrigin(request.headers.origin, this.origins) || this.sockets.clients.size >= 1000) {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      this.sockets.handleUpgrade(request, socket, head, (ws) => this.sockets.emit("connection", ws, request));
    });
    this.sockets.on("connection", (ws) => {
      const firstViewer = this.viewerCount() === 1;
      (ws as WebSocket & { alive?: boolean }).alive = true;
      ws.on("pong", () => { (ws as WebSocket & { alive?: boolean }).alive = true; });
      ws.on("error", () => ws.terminate());
      ws.on("message", () => ws.close(1008, "read-only feed"));
      ws.send(JSON.stringify({ type: "snapshot", seq: ++this.sequence, at: Date.now(), data: this.state.snapshot() }));
      if (firstViewer) this.firstViewerHandler();
    });
  }

  async listen(host: string, port: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        this.http.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        this.http.off("error", onError);
        resolve();
      };
      this.http.once("error", onError);
      this.http.listen(port, host, onListening);
    });
    this.heartbeat = setInterval(() => {
      for (const ws of this.sockets.clients) {
        const socket = ws as WebSocket & { alive?: boolean };
        if (socket.alive === false) { socket.terminate(); continue; }
        socket.alive = false;
        socket.ping();
      }
    }, 30_000);
    this.heartbeat.unref();
  }

  address() { return this.http.address(); }

  viewerCount(): number {
    let count = 0;
    for (const ws of this.sockets.clients) if (ws.readyState === WebSocket.OPEN) count += 1;
    return count;
  }

  setFirstViewerHandler(handler: () => void) { this.firstViewerHandler = handler; }

  async close(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const ws of this.sockets.clients) ws.terminate();
    await new Promise<void>((resolve) => this.sockets.close(() => resolve()));
    await new Promise<void>((resolve) => this.http.close(() => resolve()));
  }

  broadcast(type: "round" | "tick" | "reveal" | "status", data: unknown) {
    const serialized = JSON.stringify({ type, seq: ++this.sequence, at: Date.now(), data });
    for (const ws of this.sockets.clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      if (ws.bufferedAmount > 1_048_576) { ws.terminate(); continue; }
      ws.send(serialized);
    }
  }

  private checkReferralRate(request: IncomingMessage) {
    const key = request.socket.remoteAddress ?? "unknown";
    const now = Date.now();
    if (this.referralRate.size > 10_000) {
      for (const [address, entry] of this.referralRate) {
        if (entry.resetAt <= now) this.referralRate.delete(address);
      }
    }
    const entry = this.referralRate.get(key);
    if (!entry || entry.resetAt <= now) {
      this.referralRate.set(key, { resetAt: now + 60_000, count: 1 });
      return;
    }
    entry.count += 1;
    if (entry.count > 40) throw new ReferralError(429, "referral request rate limit exceeded");
  }

  private async readReferralBody(request: IncomingMessage): Promise<Record<string, unknown>> {
    if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
      throw new ReferralError(415, "content type must be application/json");
    }
    const length = Number(request.headers["content-length"] ?? 0);
    if (!Number.isSafeInteger(length) || length > 2048) throw new ReferralError(413, "referral request body is too large");
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > 2048) throw new ReferralError(413, "referral request body is too large");
      chunks.push(buffer);
    }
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("invalid body");
      return body as Record<string, unknown>;
    } catch { throw new ReferralError(400, "invalid referral JSON body"); }
  }

  private async handleReferral(request: IncomingMessage, response: ServerResponse, url: URL, origin: string) {
    if (request.method === "GET" && url.pathname === "/api/referrals/binding-capabilities") {
      json(response, 200, { version: 1, enabled: this.referralBindingEnabled,
        reason: this.referralBindingEnabled ? "Pinned on-chain referral binding is available." :
          "On-chain referral binding awaits a pinned program deployment.",
        programId: this.playIdentity.programId, genesisHash: this.playIdentity.genesisHash });
      return;
    }
    const offer = this.referralCampaign
      ? await this.referralCampaign.service.publicOffer(this.referralCampaign.id) : null;
    if (request.method === "GET" && url.pathname === "/api/referrals/status") {
      json(response, 200, this.referrals ? {
        enabled: true, network: this.referrals.network,
        programId: this.referrals.programIdString, vaultAddress: this.referrals.vaultAddressString,
        rewardsEnabled: offer?.acceptingWagers ?? false,
        ...(offer ? { campaign: offer } : {}),
      } : { enabled: false, rewardsEnabled: false });
      return;
    }
    if (!this.referrals) throw new ReferralError(503, "referral pilot is disabled");
    this.checkReferralRate(request);
    if (request.method === "GET" && url.pathname === "/api/referrals/resolve") {
      json(response, 200, this.referrals.resolveRef(url.searchParams.get("ref")));
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/referrals/handle") {
      json(response, 200, this.referrals.handleForWallet(url.searchParams.get("wallet")));
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/referrals/handle-challenge") {
      json(response, 200, this.referrals.createHandleChallenge(
        url.searchParams.get("wallet"), url.searchParams.get("handle"), origin,
      ));
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/referrals/challenge") {
      json(response, 200, this.referrals.createChallenge(
        url.searchParams.get("wallet"), url.searchParams.get("action"),
        url.searchParams.get("referrer"), origin,
      ));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/referrals/register") {
      json(response, 200, await this.referrals.register(await this.readReferralBody(request), origin));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/referrals/handle") {
      json(response, 200, this.referrals.claimHandle(await this.readReferralBody(request), origin));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/referrals/dashboard") {
      const dashboard = this.referrals.dashboard(await this.readReferralBody(request), origin);
      const history = this.referralCampaign ? {
        id: this.referralCampaign.id,
        network: this.referrals.network,
        activity: await this.referralCampaign.service.referrerActivity(this.referralCampaign.id, dashboard.wallet),
      } : null;
      json(response, 200, history ? {
        ...dashboard,
        rewards: offer ? { status: "pilot-manual-review", claimableLamports: "0" } : dashboard.rewards,
        campaignHistory: history,
        ...(offer ? { campaign: { ...offer, activity: history.activity } } : {}),
      } : dashboard);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/referrals/record-bet") {
      const body = await this.readReferralBody(request);
      json(response, 200, await this.referrals.recordBet(body.signature));
      return;
    }
    throw new ReferralError(404, "referral endpoint not found");
  }

  private checkPlayRate(request: IncomingMessage) {
    const key = request.socket.remoteAddress ?? "unknown";
    const now = Date.now();
    if (this.playRate.size > 10_000) {
      for (const [address, entry] of this.playRate) if (entry.resetAt <= now) this.playRate.delete(address);
    }
    const entry = this.playRate.get(key);
    if (!entry || entry.resetAt <= now) {
      this.playRate.set(key, { resetAt: now + 60_000, count: 1 });
      return;
    }
    if (++entry.count > 120) throw new PlayRelayError(429, "play API rate limit exceeded");
  }

  private async readPlayBody(request: IncomingMessage): Promise<Record<string, unknown>> {
    if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
      throw new PlayRelayError(415, "content type must be application/json");
    }
    const length = Number(request.headers["content-length"] ?? 0);
    if (!Number.isSafeInteger(length) || length > 4096) throw new PlayRelayError(413, "play request is too large");
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > 4096) throw new PlayRelayError(413, "play request is too large");
      chunks.push(buffer);
    }
    try {
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid body");
      const body = parsed as Record<string, unknown>;
      if (Object.keys(body).sort().join(",") !== "action,lastValidBlockHeight,owner,transactionBase64") {
        throw new Error("unexpected fields");
      }
      return body;
    } catch { throw new PlayRelayError(400, "invalid play request body"); }
  }

  private async handlePlay(request: IncomingMessage, response: ServerResponse, url: URL) {
    this.checkPlayRate(request);
    if (request.method === "GET" && url.pathname === "/api/play/capabilities") {
      json(response, 200, this.playRelay ? await this.playRelay.capabilities() : {
        version: 2, enabled: false, reason: "Instant play has not been enabled on this deployment",
        ...this.playIdentity, sponsor: "",
      });
      return;
    }
    if (!this.playRelay) throw new PlayRelayError(503, "instant play is disabled");
    if (request.method === "GET" && url.pathname === "/api/play/blockhash") {
      json(response, 200, await this.playRelay.blockhash());
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/play/submit") {
      json(response, 200, await this.playRelay.submit(await this.readPlayBody(request)));
      return;
    }
    throw new PlayRelayError(404, "play endpoint not found");
  }

  private checkV4Rate(request: IncomingMessage, action: string): void {
    const key = `${request.socket.remoteAddress ?? "unknown"}:${action}`;
    const now = Date.now();
    if (this.v4Rate.size > 10_000) {
      for (const [address, entry] of this.v4Rate) {
        if (entry.resetAt <= now) this.v4Rate.delete(address);
      }
    }
    if (this.v4Rate.size >= 10_000 && !this.v4Rate.has(key)) {
      throw new V4CashoutHttpError(429, "V4 request rate limit exceeded");
    }
    const limit = action === "ticket" || action === "placement" ? 12 :
      action === "click" ? 30 : 60;
    const entry = this.v4Rate.get(key);
    if (!entry || entry.resetAt <= now) {
      this.v4Rate.set(key, { resetAt: now + 60_000, count: 1 });
    } else if (++entry.count > limit) {
      throw new V4CashoutHttpError(429, "V4 request rate limit exceeded");
    }
  }

  private async readV4Body(request: IncomingMessage,
    keys: string): Promise<Record<string, unknown>> {
    if (!/^application\/json(?:\s*;|$)/.test(
      request.headers["content-type"]?.toLowerCase() ?? "")) {
      throw new V4CashoutHttpError(415, "content type must be application/json");
    }
    const length = Number(request.headers["content-length"] ?? 0);
    if (!Number.isSafeInteger(length) || length < 0 || length > 3_072) {
      throw new V4CashoutHttpError(413, "V4 request is too large");
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > 3_072) {
        throw new V4CashoutHttpError(413, "V4 request is too large");
      }
      chunks.push(buffer);
    }
    let body: unknown;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw new V4CashoutHttpError(400, "invalid V4 JSON"); }
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).sort().join(",") !== keys) {
      throw new V4CashoutHttpError(400, "invalid V4 request fields");
    }
    return body as Record<string, unknown>;
  }

  private async handleV4Cashout(request: IncomingMessage,
    response: ServerResponse, url: URL): Promise<void> {
    const unbound = url.pathname.startsWith("/api/play-v4/unbound-placement");
    const placementPath = unbound ? "unbound-placement" : "placement";
    const placement = unbound ? this.v4UnboundPlacement : this.v4Placement;
    if (request.method === "GET" &&
        url.pathname === `/api/play-v4/${placementPath}-capabilities`) {
      json(response, 200, placement
        ? placement.capabilities()
        : { version: 4, enabled: false,
          reason: `V4 ${placementPath} has not been enabled on this deployment` });
      return;
    }
    if (url.pathname === `/api/play-v4/${placementPath}-status` &&
        request.method === "GET") {
      if (!placement) {
        throw new V4CashoutHttpError(503, "V4 placement is disabled");
      }
      this.checkV4Rate(request, `${placementPath}-status`);
      const owner = url.searchParams.get("owner");
      const roundId = url.searchParams.get("roundId");
      if (!owner || !roundId || url.searchParams.size !== 2 ||
          owner.length > 44 || !/^(0|[1-9][0-9]{0,19})$/.test(roundId) ||
          BigInt(roundId) > 0xffff_ffff_ffff_ffffn) {
        throw new V4CashoutHttpError(400, "invalid V4 placement status query");
      }
      try { json(response, 200, placement.status(owner, roundId)); }
      catch (error) {
        json(response, error instanceof V4PlacementInputError ? 400 : 503,
          { error: error instanceof V4PlacementInputError
            ? "invalid V4 placement status query" : "V4 placement status unavailable" });
      }
      return;
    }
    if (url.pathname === `/api/play-v4/${placementPath}` &&
        request.method === "POST" && url.searchParams.size === 0) {
      if (!placement) {
        throw new V4CashoutHttpError(503, "V4 placement is disabled");
      }
      if (!request.headers.origin || !this.origins.has(request.headers.origin)) {
        throw new V4CashoutHttpError(403, "V4 placement requires an allowed browser origin");
      }
      this.checkV4Rate(request, placementPath);
      const body = await this.readV4Body(request,
        "maxCashoutBps,owner,roundId,stake,transactionBase64");
      const { owner, roundId, stake, maxCashoutBps,
        transactionBase64 } = body;
      if (typeof owner !== "string" || owner.length < 32 || owner.length > 44 ||
          typeof roundId !== "string" ||
          !/^(0|[1-9][0-9]{0,19})$/.test(roundId) ||
          BigInt(roundId) > 0xffff_ffff_ffff_ffffn ||
          typeof stake !== "string" || !/^[1-9][0-9]{0,10}$/.test(stake) ||
          !Number.isSafeInteger(maxCashoutBps) ||
          (maxCashoutBps as number) < 10_103 ||
          (maxCashoutBps as number) > 1_000_000 ||
          typeof transactionBase64 !== "string" ||
          transactionBase64.length === 0 ||
          transactionBase64.length > 1_644 ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(transactionBase64)) {
        throw new V4CashoutHttpError(400, "invalid V4 placement input");
      }
      const bytes = Buffer.from(transactionBase64, "base64");
      if (bytes.length === 0 || bytes.length > 1_232 ||
          bytes.toString("base64") !== transactionBase64) {
        throw new V4CashoutHttpError(400, "invalid V4 placement transaction encoding");
      }
      try {
        const pending = placement.submit({ owner, roundId,
          stake, maxCashoutBps: maxCashoutBps as number,
          delegateSignedTransaction: bytes });
        if (unbound) {
          const outcome = await awaitPlacementOrProcessing(pending, 8_000);
          if (outcome.kind === "processing") {
            // Promise.race observes later rejection. Status exposes the
            // ingress in-flight state and then its durable journal result.
            void pending.catch(logV4PlacementAdmission);
            json(response, 202, { kind: "processing" });
            return;
          }
          json(response, 202, outcome.value);
        } else json(response, 202, await pending);
      } catch (error) {
        if (error instanceof V4PlacementInputError) {
          json(response, 400, { error: error.message });
          return;
        }
        logV4PlacementAdmission(error);
        let attempt: V4PlacementAttemptStatus | null = null;
        try { attempt = placement.status(owner, roundId); }
        catch { /* journal status may be unavailable during recovery */ }
        json(response, 409, {
          error: "V4 placement unresolved; check on-chain position before retrying",
          attempt,
        });
      }
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/play-v4/capabilities") {
      json(response, 200, this.v4Cashout
        ? this.v4Cashout.capabilities()
        : { version: 4, enabled: false,
          reason: "V4 cashout has not been enabled on this deployment" });
      return;
    }
    if (!this.v4Cashout) {
      throw new V4CashoutHttpError(503, "V4 cashout is disabled");
    }
    if (request.method === "GET" && url.pathname === "/api/play-v4/cashout-status") {
      this.checkV4Rate(request, "status");
      const key = url.searchParams.get("placementKey");
      if (!key || key.length > 512 || url.searchParams.size !== 1) {
        throw new V4CashoutHttpError(400, "invalid V4 placement key");
      }
      json(response, 200, this.v4Cashout.status(key));
      return;
    }
    if (request.method !== "POST" ||
        !["/api/play-v4/cashout-ticket", "/api/play-v4/cashout-click"]
          .includes(url.pathname) || url.searchParams.size !== 0) {
      throw new V4CashoutHttpError(404, "V4 cashout endpoint not found");
    }
    if (!request.headers.origin || !this.origins.has(request.headers.origin)) {
      throw new V4CashoutHttpError(403, "V4 cashout requires an allowed browser origin");
    }
    const ticket = url.pathname.endsWith("cashout-ticket");
    this.checkV4Rate(request, ticket ? "ticket" : "click");
    const body = await this.readV4Body(request, ticket
      ? "placementKey,roundId,transactionBase64"
      : "delegateSignatureBase64url,nonce,placementKey");
    const placementKey = body.placementKey;
    if (typeof placementKey !== "string" ||
        placementKey.length === 0 || placementKey.length > 512) {
      throw new V4CashoutHttpError(400, "invalid V4 placement key");
    }
    if (ticket) {
      const roundId = body.roundId;
      const encoded = body.transactionBase64;
      if (typeof roundId !== "string" ||
          !/^(0|[1-9][0-9]{0,19})$/.test(roundId) ||
          BigInt(roundId) > 0xffff_ffff_ffff_ffffn ||
          typeof encoded !== "string" || encoded.length === 0 ||
          encoded.length > 1_644 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
        throw new V4CashoutHttpError(400, "invalid V4 cashout ticket input");
      }
      const bytes = Buffer.from(encoded, "base64");
      if (bytes.length === 0 || bytes.length > 1_232 ||
          bytes.toString("base64") !== encoded) {
        throw new V4CashoutHttpError(400, "invalid V4 cashout transaction encoding");
      }
      try {
        json(response, 200, await this.v4Cashout.offer(placementKey,
          BigInt(roundId), bytes));
      } catch (error) {
        logV4AdmissionFailure("V4 cashout ticket", error);
        json(response, 503, { error: "V4 cashout ticket preparation unavailable" });
      }
      return;
    }
    if (typeof body.nonce !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(body.nonce) ||
        typeof body.delegateSignatureBase64url !== "string" ||
        !/^[A-Za-z0-9_-]{86}$/.test(body.delegateSignatureBase64url)) {
      throw new V4CashoutHttpError(400, "invalid V4 cashout click proof");
    }
    try {
      const result = await this.v4Cashout.click(placementKey, body.nonce,
        body.delegateSignatureBase64url);
      json(response, 202, result);
    } catch {
      const attempt = this.v4Cashout.status(placementKey);
      json(response, attempt.kind === "none" ? 409 : 202, {
        error: "V4 cashout click unresolved; check the on-chain bet and request status",
        attempt,
      });
    }
  }

  private async handleHttp(request: IncomingMessage, response: ServerResponse) {
    const origin = request.headers.origin;
    if (origin && !allowedOrigin(origin, this.origins)) {
      json(response, 403, { error: "origin not allowed" });
      return;
    }
    if (origin) response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Vary", "Origin");
    if (request.method === "OPTIONS") {
      response.writeHead(204, { "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type" });
      response.end();
      return;
    }
    let url: URL;
    try { url = new URL(request.url ?? "/", "http://localhost"); }
    catch { json(response, 400, { error: "invalid url" }); return; }
    try {
      if (url.pathname.startsWith("/api/referrals/")) {
        await this.handleReferral(request, response, url, origin ?? this.origins.values().next().value ?? "unscoped");
        return;
      }
      if (url.pathname.startsWith("/api/play/")) {
        await this.handlePlay(request, response, url);
        return;
      }
      if (url.pathname.startsWith("/api/play-v4/")) {
        await this.handleV4Cashout(request, response, url);
        return;
      }
      if (request.method !== "GET") { json(response, 405, { error: "method not allowed" }); return; }
      switch (url.pathname) {
        case "/api/state": json(response, 200, this.state.snapshot()); return;
        case "/api/rounds": {
          const limit = Number(url.searchParams.get("limit") ?? "20");
          json(response, 200, { rounds: this.store.listRounds(Number.isFinite(limit) ? limit : 20).map(publicRound).filter(Boolean) });
          return;
        }
        case "/api/vault": json(response, 200, await this.state.vault()); return;
        case "/api/bankroll": {
          if (!this.bankroll) { json(response, 503, { error: "bankroll metrics are unavailable" }); return; }
          json(response, 200, await this.bankroll.snapshot()); return;
        }
        case "/healthz": json(response, 200, { alive: true }); return;
        case "/readyz": {
          const snapshot = this.state.snapshot();
          json(response, snapshot.status === "ok" ? 200 : 503, { ready: snapshot.status === "ok", currentSlot: snapshot.currentSlot });
          return;
        }
        default: {
          const match = /^\/api\/rounds\/(0|[1-9][0-9]*)$/.exec(url.pathname);
          if (match) {
            const round = publicRound(this.store.getRound(match[1]));
            json(response, round ? 200 : 404, round ? { round } : { error: "round not found" });
            return;
          }
          json(response, 404, { error: "not found" });
        }
      }
    } catch (error) {
      if (error instanceof BankrollRpcRateLimitedError) {
        json(response, 503, { error: error.message });
        return;
      }
      if (error instanceof PlayRelayError) {
        json(response, error.status, { error: error.message, ...(error.signature ? { signature: error.signature } : {}) });
        return;
      }
      if (error instanceof V4CashoutHttpError) {
        json(response, error.status, { error: error.message });
        return;
      }
      if (error instanceof ReferralError) { json(response, error.status, { error: error.message }); return; }
      json(response, 503, { error: "service unavailable" });
    }
  }
}
