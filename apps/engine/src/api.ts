import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { BankrollRpcRateLimitedError, type BankrollSnapshot } from "./bankroll.ts";
import { ReferralError, type ReferralService } from "./referrals.ts";
import type { ReferralCampaignService } from "./referral-campaign.ts";
import { PlayRelayError, type PlayRelay, type PlayRelayCapabilities } from "./play-relay.ts";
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

  constructor(store: EngineStore, state: ApiState, allowedOrigins: string[], bankroll: BankrollMetricsSource | null = null,
    referrals: ReferralService | null = null, playRelay: PlayRelay | null = null,
    playIdentity: Pick<PlayRelayCapabilities, "programId" | "genesisHash"> = { programId: "", genesisHash: "" },
    referralCampaign: { service: ReferralCampaignService; id: string } | null = null,
    referralBindingEnabled = false) {
    this.store = store;
    this.state = state;
    this.bankroll = bankroll;
    this.referrals = referrals;
    this.referralCampaign = referralCampaign;
    this.playRelay = playRelay;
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
      if (error instanceof ReferralError) { json(response, error.status, { error: error.message }); return; }
      json(response, 503, { error: "service unavailable" });
    }
  }
}
