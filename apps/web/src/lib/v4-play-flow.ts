import type { Idl } from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";
import { InMemoryPlaySession,
  type V4PreparedSponsoredPlacement } from "./play-session.ts";
import { readV4CashoutSnapshot } from "./v4-cashout-snapshot.ts";
import { SourceOnlyV4CashoutTicketClient,
  type V4CashoutTicketApi } from "./v4-cashout-ticket-client.ts";
import { SourceOnlyV4PlacementClient,
  type V4PlacementApi, type V4PlacementSubmitResult }
  from "./v4-placement-client.ts";

type V4BrowserRpc = Parameters<typeof readV4CashoutSnapshot>[0]["connection"];

/** Source-only browser flow for one V4 wager. The live V2 game does not
 * instantiate this class. Neither an HTTP receipt nor a journal status is a
 * win: callers show the checked on-chain position from observe(). */
export class SourceOnlyV4PlayFlow {
  private readonly session: InMemoryPlaySession;
  private readonly prepared: V4PreparedSponsoredPlacement;
  private readonly connection: V4BrowserRpc;
  private readonly idlBytes: Uint8Array;
  private readonly placement: SourceOnlyV4PlacementClient;
  private readonly cashoutApi: V4CashoutTicketApi;
  private ticket: SourceOnlyV4CashoutTicketClient | null = null;
  private placing = false;
  private preparingCashout = false;
  private disposed = false;

  constructor(input: {
    session: InMemoryPlaySession;
    prepared: V4PreparedSponsoredPlacement;
    connection: V4BrowserRpc;
    idlBytes: Uint8Array;
    placementApi: V4PlacementApi;
    cashoutApi: V4CashoutTicketApi;
  }) {
    this.session = input.session;
    this.prepared = Object.freeze({ ...input.prepared,
      owner: new PublicKey(input.prepared.owner),
      delegate: new PublicKey(input.prepared.delegate),
      sponsor: new PublicKey(input.prepared.sponsor),
      round: new PublicKey(input.prepared.round),
      playBet: new PublicKey(input.prepared.playBet),
      escrow: new PublicKey(input.prepared.escrow),
      serializedTransaction: Uint8Array.from(input.prepared.serializedTransaction),
    });
    this.connection = input.connection;
    this.idlBytes = Uint8Array.from(input.idlBytes);
    this.placement = new SourceOnlyV4PlacementClient(input.session,
      this.prepared, input.placementApi);
    this.cashoutApi = input.cashoutApi;
  }

  get cashoutState() {
    return this.disposed ? "closed" : this.ticket?.state ?? "idle";
  }

  get placementState() {
    return this.disposed ? "closed" : this.placement.state;
  }

  /** Exactly one delegate-signed submission. An ambiguous response never
   * triggers a second transaction; observe() must resolve it. */
  async place(): Promise<V4PlacementSubmitResult> {
    this.assertOpen();
    if (this.placing) throw new Error("V4 placement is already processing.");
    this.placing = true;
    try {
      await this.placement.start();
      this.assertOpen();
      return await this.placement.submit();
    } finally { this.placing = false; }
  }

  async observe(commitment: "processed" | "finalized" = "finalized") {
    this.assertOpen();
    const [journal, position] = await Promise.allSettled([
      this.placement.status(),
      this.placement.readPosition(this.connection, commitment),
    ]);
    this.assertOpen();
    if (position.status === "rejected") throw position.reason;
    // Sponsor status is a recovery hint. An engine outage or invalid journal
    // response must not hide a recorded request or payout from the player.
    return Object.freeze({
      journal: journal.status === "fulfilled" ? journal.value
        : Object.freeze({ kind: "unverified" as const }),
      position: position.value,
    });
  }

  /** Build and refresh a no-popup ticket before the player's click. The
   * sponsor journal must have finalized placement, and the processed account
   * must still be open. The ticket service rechecks both RPCs independently. */
  async prepareCashout(onChange: () => void = () => {}): Promise<void> {
    this.assertOpen();
    if (this.ticket || this.preparingCashout) {
      throw new Error("V4 cashout ticket is already active.");
    }
    this.preparingCashout = true;
    try {
      const { journal, position } = await this.observe("processed");
      if (!journal || typeof journal !== "object" ||
        !["signed", "finalized_success"].includes(String(
          (journal as { kind?: unknown }).kind)) ||
        typeof (journal as { intentKey?: unknown }).intentKey !== "string" ||
        position.kind !== "present" || position.roundState !== "open" ||
        position.outcome !== "open") {
        throw new Error("V4 cashout needs a signed placement and an open on-chain bet.");
      }
      const idl = await this.reviewedIdl();
      this.assertOpen();
      const placementKey = (journal as { intentKey: string }).intentKey;
      const ticket = new SourceOnlyV4CashoutTicketClient(this.session, {
        placementKey, roundId: this.prepared.roundId,
        round: this.prepared.round, playBet: this.prepared.playBet,
        sponsor: this.prepared.sponsor,
        programDataSha256: this.prepared.programDataSha256,
        idlSha256: this.prepared.idlSha256,
      }, async () => {
        const snapshot = await readV4CashoutSnapshot({
          connection: this.connection, idl,
          programId: this.session.programId, owner: this.session.owner,
          sponsor: this.prepared.sponsor,
          roundId: this.prepared.roundId,
          expectedGenesisHash: this.session.genesisHash,
        });
        this.session.activate(snapshot.grant, snapshot.observedSlot);
        return this.session.prepareV4SponsoredCashout(snapshot);
      }, this.cashoutApi, onChange);
      this.ticket = ticket;
      try { await ticket.start(); }
      catch (error) {
        // A failed offer already scheduled a bounded background refresh.
        // Keep that client so its next request can reuse the same candidate.
        if (ticket.state !== "expired") {
          ticket.dispose();
          if (this.ticket === ticket) this.ticket = null;
        }
        throw error;
      }
      this.assertOpen();
    } finally { this.preparingCashout = false; }
  }

  /** One local click is terminal, even when HTTP reports an unknown result. */
  async clickCashout(): Promise<unknown> {
    this.assertOpen();
    if (!this.ticket) throw new Error("V4 cashout ticket is not prepared.");
    return this.ticket.click();
  }

  async cashoutStatus(): Promise<unknown> {
    this.assertOpen();
    if (!this.ticket) throw new Error("V4 cashout ticket is not prepared.");
    return this.ticket.status();
  }

  dispose(): void {
    this.disposed = true;
    this.ticket?.dispose();
    this.ticket = null;
  }

  private assertOpen(): void {
    if (this.disposed) throw new Error("V4 play flow is closed.");
  }

  private async reviewedIdl(): Promise<Idl> {
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",
      Uint8Array.from(this.idlBytes))),
    (byte) => byte.toString(16).padStart(2, "0")).join("");
    if (digest !== this.prepared.idlSha256) {
      throw new Error("V4 cashout IDL differs from the reviewed placement.");
    }
    let idl: Idl;
    try { idl = JSON.parse(new TextDecoder().decode(this.idlBytes)) as Idl; }
    catch { throw new Error("V4 cashout IDL is invalid."); }
    if (idl.address !== this.session.programId.toBase58() ||
        idl.metadata?.name !== "crash_bankroll" ||
        !idl.accounts?.some((account) => account.name === "PlaySession")) {
      throw new Error("V4 cashout IDL identity differs from the reviewed placement.");
    }
    return idl;
  }
}
