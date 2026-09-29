import { PublicKey } from "@solana/web3.js";
import { InMemoryPlaySession, type V4CashoutClickChallenge,
  type V4PreparedSponsoredCashout } from "./play-session.ts";

/** Source-only browser orchestration. The V2 game does not instantiate this. */
export type V4CashoutTicketApi = Readonly<{
  capabilities(): Promise<{ version: number; enabled: boolean;
    programId?: string; genesisHash?: string; sponsor?: string;
    programDataSha256?: string; idlSha256?: string }>;
  offer(input: { placementKey: string; roundId: string;
    transactionBase64: string }): Promise<unknown>;
  click(input: { placementKey: string; nonce: string;
    delegateSignatureBase64url: string }): Promise<unknown>;
  status(placementKey: string): Promise<unknown>;
}>;

/** The delegate proof may have reached the sponsor. Never retry it blindly. */
export class V4CashoutClickUncertainError extends Error {
  constructor() {
    super("V4 cashout click acknowledgement is uncertain; check the on-chain position.");
    this.name = "V4CashoutClickUncertainError";
  }
}

/** Browser transport for the disabled-by-default engine route. Responses are
 * bounded and never treated as on-chain receipts. */
export function createV4CashoutTicketHttpApi(engineUrl: string,
  fetcher: typeof fetch = fetch): V4CashoutTicketApi {
  let base: URL;
  try { base = new URL(engineUrl); }
  catch { throw new Error("V4 cashout engine URL is invalid."); }
  if (base.username || base.password || base.search || base.hash ||
      base.pathname !== "/" ||
      (base.protocol !== "https:" &&
        !(base.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname)))) {
    throw new Error("V4 cashout engine URL must be a secure origin.");
  }
  async function request(path: string, init: RequestInit,
    expectedStatus: number, deadlineMs: number): Promise<unknown> {
    const response = await fetcher(base.origin + path, {
      ...init, cache: "no-store", credentials: "omit",
      mode: "cors", signal: AbortSignal.timeout(deadlineMs),
    });
    if (response.status !== expectedStatus) {
      throw new Error("V4 cashout engine request was unavailable.");
    }
    const body = await response.text();
    if (body.length === 0 || body.length > 4_096) {
      throw new Error("V4 cashout engine response is invalid.");
    }
    try { return JSON.parse(body) as unknown; }
    catch { throw new Error("V4 cashout engine response is invalid."); }
  }
  const post = (path: string, body: unknown, status: number,
    deadlineMs: number) => request(path,
    { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body) }, status, deadlineMs);
  return Object.freeze({
    capabilities: async () => request("/api/play-v4/capabilities",
      { method: "GET" }, 200, 5_000) as Promise<{ version: number; enabled: boolean;
        programId?: string; genesisHash?: string; sponsor?: string;
        programDataSha256?: string; idlSha256?: string }>,
    // The sponsor performs several independent RPC checks in sequence. A
    // twelve-second browser abort can discard a quote that is still valid.
    offer: (body) => post("/api/play-v4/cashout-ticket", body, 200, 24_000),
    click: async (body) => {
      const result = await post("/api/play-v4/cashout-click", body, 202, 4_000);
      if (!result || typeof result !== "object" || Array.isArray(result)) {
        throw new Error("V4 cashout acknowledgement is uncertain; check on-chain status.");
      }
      const receipt = result as Record<string, unknown>;
      if (Object.keys(receipt).sort().join(",") !==
            "cashoutKey,kind,signature" ||
          receipt.kind !== "submitted" ||
          typeof receipt.cashoutKey !== "string" ||
          receipt.cashoutKey.length === 0 || receipt.cashoutKey.length > 512 ||
          typeof receipt.signature !== "string" ||
          !/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(receipt.signature)) {
        throw new Error("V4 cashout acknowledgement is uncertain; check on-chain status.");
      }
      return result;
    },
    status: (placementKey) => request("/api/play-v4/cashout-status?placementKey=" +
      encodeURIComponent(placementKey), { method: "GET" }, 200, 5_000),
  });
}
export type V4CashoutPosition = Readonly<{
  placementKey: string;
  roundId: bigint;
  round: PublicKey;
  playBet: PublicKey;
  sponsor: PublicKey;
  programDataSha256: string;
  idlSha256: string;
}>;
type Ready = { challenge: V4CashoutClickChallenge;
  candidate: V4PreparedSponsoredCashout; usableUntilMs: number;
  refreshAfterMs: number };
const FAILED_CANDIDATE_RETRY_MS = 30_000;

function ticketResponse(raw: unknown, placementKey: string):
    V4CashoutClickChallenge {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("V4 cashout ticket response is malformed.");
  }
  const value = raw as Record<string, unknown>;
  for (const key of ["nonce", "message", "round", "playBet", "owner",
    "delegate", "signedTransactionSha256"] as const) {
    if (typeof value[key] !== "string") {
      throw new Error("V4 cashout ticket response is malformed.");
    }
  }
  if (!Number.isSafeInteger(value.expiresAtMs)) {
    throw new Error("V4 cashout ticket expiry is malformed.");
  }
  return { nonce: value.nonce as string, message: value.message as string,
    expiresAtMs: value.expiresAtMs as number, placementKey,
    round: value.round as string, playBet: value.playBet as string,
    owner: value.owner as string, delegate: value.delegate as string,
    signedTransactionSha256: value.signedTransactionSha256 as string };
}

/** The engine's ticket lasts 20 seconds from issuance; its click challenge
 * lasts 30 seconds from the same issuance. Keep two seconds of local margin. */
export class SourceOnlyV4CashoutTicketClient {
  private readonly session: InMemoryPlaySession;
  private readonly position: V4CashoutPosition;
  private readonly prepare: () => Promise<V4PreparedSponsoredCashout>;
  private readonly api: V4CashoutTicketApi;
  private readonly onChange: () => void;
  private ready: Ready | null = null;
  private failedCandidate: { value: V4PreparedSponsoredCashout;
    preparedAtMs: number } | null = null;
  private inflight: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private clicked = false;
  private enabled = false;

  constructor(session: InMemoryPlaySession,
    position: V4CashoutPosition,
    prepare: () => Promise<V4PreparedSponsoredCashout>,
    api: V4CashoutTicketApi,
    onChange: () => void = () => {}) {
    if (typeof position.placementKey !== "string" ||
        position.placementKey.length === 0 ||
        position.placementKey.length > 512 ||
        typeof position.roundId !== "bigint" ||
        position.roundId < 0n ||
        position.roundId > 0xffff_ffff_ffff_ffffn ||
        !(position.round instanceof PublicKey) ||
        !(position.playBet instanceof PublicKey) ||
        !(position.sponsor instanceof PublicKey) ||
        !/^[0-9a-f]{64}$/.test(position.programDataSha256) ||
        !/^[0-9a-f]{64}$/.test(position.idlSha256) ||
        [position.round, position.playBet, position.sponsor].some((key) =>
          key.equals(PublicKey.default))) {
      throw new Error("V4 cashout position is invalid.");
    }
    this.session = session;
    this.position = position;
    this.prepare = prepare;
    this.api = api;
    this.onChange = onChange;
  }

  get state(): "idle" | "refreshing" | "ready" | "expired" | "clicked" | "closed" {
    if (this.disposed) return "closed";
    if (this.clicked) return "clicked";
    if (this.ready && Date.now() < this.ready.usableUntilMs) return "ready";
    if (this.inflight) return "refreshing";
    return this.enabled ? "expired" : "idle";
  }

  async start(): Promise<void> {
    if (this.disposed || this.clicked) throw new Error("V4 cashout client is closed.");
    const capability = await this.api.capabilities();
    if (capability.version !== 4 || capability.enabled !== true ||
        capability.programId !== this.session.programId.toBase58() ||
        capability.genesisHash !== this.session.genesisHash ||
        capability.sponsor !== this.position.sponsor.toBase58() ||
        capability.programDataSha256 !== this.position.programDataSha256 ||
        capability.idlSha256 !== this.position.idlSha256) {
      throw new Error("V4 cashout capability differs from the reviewed position.");
    }
    this.enabled = true;
    await this.refresh();
  }

  async refresh(): Promise<void> {
    if (this.disposed || this.clicked || !this.enabled) {
      throw new Error("V4 cashout ticket refresh is unavailable.");
    }
    if (this.inflight) return this.inflight;
    const job = (async () => {
      const retry = this.failedCandidate;
      const candidate = retry && Date.now() - retry.preparedAtMs >= 0 &&
        Date.now() - retry.preparedAtMs < FAILED_CANDIDATE_RETRY_MS
        ? retry.value : await this.prepare();
      const preparedAtMs = candidate === retry?.value
        ? retry.preparedAtMs : Date.now();
      if (this.disposed || this.clicked) return;
      if (candidate.kind !== "source-only-v4-cashout-candidate" ||
          !candidate.round.equals(this.position.round) ||
          !candidate.playBet.equals(this.position.playBet) ||
          !candidate.sponsor.equals(this.position.sponsor) ||
          !candidate.owner.equals(this.session.owner) ||
          !candidate.delegate.equals(this.session.delegate)) {
        throw new Error("V4 cashout candidate differs from the finalized position.");
      }
      let response: unknown;
      try {
        response = await this.api.offer({
          placementKey: this.position.placementKey,
          roundId: this.position.roundId.toString(),
          transactionBase64: candidate.transactionBase64,
        });
      } catch (error) {
        if (!this.disposed && !this.clicked) {
          this.failedCandidate = { value: candidate, preparedAtMs };
        }
        throw error;
      }
      this.failedCandidate = null;
      if (this.disposed || this.clicked) return;
      const challenge = ticketResponse(response, this.position.placementKey);
      const expected = { placementKey: this.position.placementKey,
        round: candidate.round, playBet: candidate.playBet,
        signedTransactionSha256: candidate.signedTransactionSha256 };
      // Validate the complete server message with the scoped delegate key.
      this.session.signV4CashoutClick(challenge, expected);
      const receivedAtMs = Date.now();
      const usableUntilMs = Math.min(receivedAtMs + 18_000,
        challenge.expiresAtMs - 12_000);
      if (Date.now() >= usableUntilMs) {
        throw new Error("V4 cashout ticket arrived too late to use.");
      }
      this.ready = { challenge, candidate, usableUntilMs,
        refreshAfterMs: receivedAtMs + 8_000 };
      this.armExpiry(usableUntilMs);
      this.onChange();
    })();
    this.inflight = job;
    this.onChange();
    try { await job; }
    finally {
      if (this.inflight === job) this.inflight = null;
      this.schedule();
      this.onChange();
    }
  }

  /** One click is terminal locally, including an ambiguous HTTP response.
   * The caller must inspect journal status and on-chain bet/round state; a
   * submitted request is not a paid win. */
  async click(): Promise<unknown> {
    if (this.disposed || this.clicked || !this.ready ||
        Date.now() >= this.ready.usableUntilMs) {
      throw new Error("V4 cashout has no usable prepared ticket.");
    }
    const { challenge, candidate } = this.ready;
    const proof = this.session.signV4CashoutClick(challenge, {
      placementKey: this.position.placementKey,
      round: candidate.round, playBet: candidate.playBet,
      signedTransactionSha256: candidate.signedTransactionSha256,
    });
    this.clicked = true;
    this.ready = null;
    this.clearTimer();
    this.onChange();
    try {
      return await this.api.click({ placementKey: this.position.placementKey,
        nonce: proof.nonce,
        delegateSignatureBase64url: proof.delegateSignatureBase64url });
    } catch {
      throw new V4CashoutClickUncertainError();
    }
  }

  status(): Promise<unknown> {
    return this.api.status(this.position.placementKey);
  }

  dispose(): void {
    this.disposed = true;
    this.ready = null;
    this.failedCandidate = null;
    this.clearTimer();
    this.onChange();
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
  }

  private armExpiry(usableUntilMs: number): void {
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = null;
      // A quote refresh may still be in flight. Notify the UI at the exact
      // local cutoff so an old ready button cannot remain enabled.
      this.onChange();
    }, Math.max(0, usableUntilMs - Date.now()));
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.disposed || this.clicked || !this.enabled) return;
    const delay = this.ready
      ? Math.max(2_000, this.ready.refreshAfterMs - Date.now())
      : 2_000;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.refresh().catch(() => {});
    }, delay);
  }
}
