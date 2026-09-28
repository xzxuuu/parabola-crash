import { PublicKey } from "@solana/web3.js";
import { InMemoryPlaySession,
  type V4PreparedSponsoredPlacement } from "./play-session.ts";
import { readV4PlayPosition } from "./v4-play-position.ts";

export type V4PlacementApi = Readonly<{
  capabilities(): Promise<{ version: number; enabled: boolean;
    programId?: string; genesisHash?: string; sponsor?: string;
    programDataSha256?: string; idlSha256?: string }>;
  submit(body: { owner: string; roundId: string; stake: string;
    maxCashoutBps: number; transactionBase64: string }): Promise<unknown>;
  status(owner: string, roundId: string): Promise<unknown>;
}>;

/** Source-only transport. No browser wallet or RPC credential is attached. */
export function createV4PlacementHttpApi(engineUrl: string,
  fetcher: typeof fetch = fetch): V4PlacementApi {
  let base: URL;
  try { base = new URL(engineUrl); }
  catch { throw new Error("V4 placement engine URL is invalid."); }
  if (base.username || base.password || base.search || base.hash ||
      base.pathname !== "/" ||
      (base.protocol !== "https:" &&
        !(base.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname)))) {
    throw new Error("V4 placement engine URL must be a secure origin.");
  }
  async function request(path: string, init: RequestInit,
    expectedStatus: number): Promise<unknown> {
    const response = await fetcher(base.origin + path, {
      ...init, cache: "no-store", credentials: "omit", mode: "cors",
    });
    if (response.status !== expectedStatus) {
      throw new Error("V4 placement request unresolved; check journal and on-chain status.");
    }
    const body = await response.text();
    if (body.length === 0 || body.length > 4_096) {
      throw new Error("V4 placement response is invalid.");
    }
    try { return JSON.parse(body) as unknown; }
    catch { throw new Error("V4 placement response is invalid."); }
  }
  return Object.freeze({
    capabilities: () => request("/api/play-v4/placement-capabilities",
      { method: "GET" }, 200) as ReturnType<V4PlacementApi["capabilities"]>,
    submit: (body) => request("/api/play-v4/placement", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }, 202),
    status: (owner, roundId) => request("/api/play-v4/placement-status?owner=" +
      encodeURIComponent(owner) + "&roundId=" + encodeURIComponent(roundId),
      { method: "GET" }, 200),
  });
}

const statusKinds = new Set(["reserved_unsigned", "signed",
  "finalized_success", "finalized_failure", "rent_recovered", "proven_absent"]);

/** A journal response is never a win, payout, or even a confirmed bet. The
 * caller must inspect the on-chain PlayBet and its settlement. */
export class SourceOnlyV4PlacementClient {
  private readonly session: InMemoryPlaySession;
  private readonly prepared: V4PreparedSponsoredPlacement;
  private readonly api: V4PlacementApi;
  private readonly intentKey: string;
  private enabled = false;
  private attempted = false;

  constructor(session: InMemoryPlaySession,
    prepared: V4PreparedSponsoredPlacement, api: V4PlacementApi) {
    if (prepared.kind !== "source-only-v4-placement-candidate" ||
        !prepared.owner.equals(session.owner) ||
        !prepared.delegate.equals(session.delegate) ||
        !prepared.sponsor || prepared.sponsor.equals(PublicKey.default) ||
        !/^[a-f0-9]{64}$/.test(prepared.programDataSha256) ||
        !/^[a-f0-9]{64}$/.test(prepared.idlSha256) ||
        prepared.roundId < 0n || prepared.roundId > 0xffff_ffff_ffff_ffffn ||
        prepared.stake < 10_000_000n || prepared.stake > 10_000_000_000n ||
        prepared.maxCashoutBps < 10_103 ||
        prepared.maxCashoutBps > 1_000_000 ||
        !prepared.transactionBase64 ||
        prepared.transactionBase64 !== Buffer.from(
          prepared.serializedTransaction).toString("base64")) {
      throw new Error("V4 placement candidate is invalid.");
    }
    this.session = session;
    this.prepared = Object.freeze({ ...prepared,
      serializedTransaction: Uint8Array.from(prepared.serializedTransaction),
      owner: new PublicKey(prepared.owner),
      delegate: new PublicKey(prepared.delegate),
      sponsor: new PublicKey(prepared.sponsor),
      round: new PublicKey(prepared.round),
      playBet: new PublicKey(prepared.playBet),
      escrow: new PublicKey(prepared.escrow),
    });
    this.api = api;
    this.intentKey = JSON.stringify([prepared.escrow.toBase58(),
      prepared.round.toBase58(), session.owner.toBase58(),
      "place_referral_play_bet_v4"]);
  }

  get state(): "idle" | "ready" | "attempted" {
    return this.attempted ? "attempted" : this.enabled ? "ready" : "idle";
  }

  async start(): Promise<void> {
    if (this.attempted) throw new Error("V4 placement was already attempted.");
    const capability = await this.api.capabilities();
    if (capability.version !== 4 || capability.enabled !== true ||
        capability.programId !== this.session.programId.toBase58() ||
        capability.genesisHash !== this.session.genesisHash ||
        capability.sponsor !== this.prepared.sponsor.toBase58() ||
        capability.programDataSha256 !== this.prepared.programDataSha256 ||
        capability.idlSha256 !== this.prepared.idlSha256) {
      throw new Error("V4 placement capability differs from the reviewed candidate.");
    }
    this.enabled = true;
  }

  async submit(): Promise<unknown> {
    if (!this.enabled || this.attempted) {
      throw new Error("V4 placement is unavailable or already attempted.");
    }
    this.attempted = true;
    const result = await this.api.submit({
      owner: this.session.owner.toBase58(),
      roundId: this.prepared.roundId.toString(),
      stake: this.prepared.stake.toString(),
      maxCashoutBps: this.prepared.maxCashoutBps,
      transactionBase64: this.prepared.transactionBase64,
    });
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      throw new Error("V4 placement response is invalid; check status.");
    }
    const value = result as Record<string, unknown>;
    if (!["submitted", "submission_unknown", "finalized_success",
      "finalized_failure"].includes(String(value.kind)) ||
        value.intentKey !== this.intentKey ||
        (["submitted", "submission_unknown"].includes(String(value.kind)) &&
          (typeof value.signature !== "string" ||
            !/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(value.signature)))) {
      throw new Error("V4 placement response differs from the reviewed position; check status.");
    }
    return result;
  }

  async status(): Promise<unknown> {
    const result = await this.api.status(this.session.owner.toBase58(),
      this.prepared.roundId.toString());
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      throw new Error("V4 placement journal status is invalid.");
    }
    const value = result as Record<string, unknown>;
    if (value.kind === "none" || value.kind === "processing") return result;
    if (!statusKinds.has(String(value.kind)) ||
        value.intentKey !== this.intentKey ||
        (value.signature !== null &&
          (typeof value.signature !== "string" ||
            !/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(value.signature)))) {
      throw new Error("V4 placement journal status differs from the reviewed position.");
    }
    return result;
  }

  /** Resolve journal uncertainty against the deterministic on-chain PDA.
   * An absent account remains ambiguous after rent reclamation. */
  async readPosition(connection: Parameters<typeof readV4PlayPosition>[0]["connection"],
    commitment: "processed" | "finalized" = "finalized") {
    const result = await readV4PlayPosition({ connection,
      programId: this.session.programId, owner: this.session.owner,
      roundId: this.prepared.roundId,
      expectedGenesisHash: this.session.genesisHash, commitment });
    if (!result.round.equals(this.prepared.round) ||
        !result.address.equals(this.prepared.playBet) ||
        (result.kind === "present" &&
          (result.stake !== this.prepared.stake ||
          result.maxCashoutBps !== this.prepared.maxCashoutBps ||
          !result.delegate.equals(this.prepared.delegate) ||
          !result.sponsor.equals(this.prepared.sponsor) ||
          !result.escrow.equals(this.prepared.escrow)))) {
      throw new Error("On-chain V4 Play position differs from the reviewed placement.");
    }
    return result;
  }
}
