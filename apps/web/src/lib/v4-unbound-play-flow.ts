import { PublicKey } from "@solana/web3.js";
import type { InMemoryPlaySession } from "./play-session.ts";
import type { V4RouteReview } from "./referral-v4-route-preflight.ts";
import { SourceOnlyV4CashoutTicketClient,
  type V4CashoutTicketApi } from "./v4-cashout-ticket-client.ts";
import { SourceOnlyV4PlacementClient,
  type V4PlacementApi, type V4PlacementSubmitResult }
  from "./v4-placement-client.ts";
import { prepareV4UnboundSponsoredCashout }
  from "./v4-unbound-cashout.ts";
import type { V4PreparedUnboundPlacement }
  from "./v4-unbound-placement.ts";

type BrowserRpc = Parameters<typeof prepareV4UnboundSponsoredCashout>[0]["connection"];

/** One source-only legacy PlayBet flow. Journal status remains a recovery
 * hint; only checked on-chain position bytes show a cashout or payout. */
export class SourceOnlyV4UnboundPlayFlow {
  private readonly session: InMemoryPlaySession;
  private readonly prepared: V4PreparedUnboundPlacement;
  private readonly connection: BrowserRpc;
  private readonly review: V4RouteReview;
  private readonly placement: SourceOnlyV4PlacementClient;
  private readonly cashoutApi: V4CashoutTicketApi;
  private ticket: SourceOnlyV4CashoutTicketClient | null = null;
  private placing = false;
  private preparingCashout = false;
  private disposed = false;

  constructor(input: {
    session: InMemoryPlaySession;
    prepared: V4PreparedUnboundPlacement;
    connection: BrowserRpc;
    review: V4RouteReview;
    placementApi: V4PlacementApi;
    cashoutApi: V4CashoutTicketApi;
  }) {
    const { session, prepared, review } = input;
    if (prepared.kind !== "source-only-v4-unbound-placement-candidate" ||
        !session.owner.equals(prepared.owner) ||
        !session.delegate.equals(prepared.delegate) ||
        !session.programId.equals(review.programId) ||
        session.genesisHash !== review.genesisHash ||
        prepared.programDataSha256 !== review.reviewedProgramDataSha256 ||
        prepared.idlSha256 !== review.reviewedIdlSha256 ||
        input.placementApi.route !== "unbound") {
      throw new Error("V4 unbound flow identity differs from the reviewed placement.");
    }
    this.session = session;
    this.prepared = Object.freeze({ ...prepared,
      owner: new PublicKey(prepared.owner),
      delegate: new PublicKey(prepared.delegate),
      sponsor: new PublicKey(prepared.sponsor),
      round: new PublicKey(prepared.round),
      playBet: new PublicKey(prepared.playBet),
      serializedTransaction: Uint8Array.from(prepared.serializedTransaction),
    });
    this.connection = input.connection;
    this.review = Object.freeze({ ...review,
      programId: new PublicKey(review.programId),
      idlBytes: Uint8Array.from(review.idlBytes),
      campaignIdHash: Uint8Array.from(review.campaignIdHash),
      policyHash: Uint8Array.from(review.policyHash),
    });
    this.placement = new SourceOnlyV4PlacementClient(session,
      this.prepared, input.placementApi);
    this.cashoutApi = input.cashoutApi;
  }

  get placementState() {
    return this.disposed ? "closed" : this.placement.state;
  }
  get cashoutState() {
    return this.disposed ? "closed" : this.ticket?.state ?? "idle";
  }

  async place(): Promise<V4PlacementSubmitResult> {
    this.assertOpen();
    if (this.placing) throw new Error("V4 unbound placement is already processing.");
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
      this.placement.readUnboundPosition(this.connection, commitment),
    ]);
    this.assertOpen();
    if (position.status === "rejected") throw position.reason;
    return Object.freeze({ journal: journal.status === "fulfilled"
      ? journal.value : Object.freeze({ kind: "unverified" as const }),
    position: position.value });
  }

  async prepareCashout(onChange: () => void = () => {}): Promise<void> {
    this.assertOpen();
    if (this.ticket || this.preparingCashout) {
      throw new Error("V4 unbound cashout ticket is already active.");
    }
    this.preparingCashout = true;
    try {
      const { journal, position } = await this.observe("processed");
      if (!journal || typeof journal !== "object" ||
          !["signed", "finalized_success"].includes(String(
            (journal as { kind?: unknown }).kind)) ||
          typeof (journal as { intentKey?: unknown }).intentKey !== "string" ||
          position.kind !== "present" ||
          position.roundState !== "open" || position.outcome !== "open") {
        throw new Error("V4 unbound cashout needs a signed placement and open on-chain bet.");
      }
      const placementKey = (journal as { intentKey: string }).intentKey;
      const ticket = new SourceOnlyV4CashoutTicketClient(this.session, {
        placementKey, roundId: this.prepared.roundId,
        round: this.prepared.round, playBet: this.prepared.playBet,
        sponsor: this.prepared.sponsor,
        programDataSha256: this.prepared.programDataSha256,
        idlSha256: this.prepared.idlSha256,
      }, () => prepareV4UnboundSponsoredCashout({
        connection: this.connection, review: this.review,
        session: this.session, sponsor: this.prepared.sponsor,
        roundId: this.prepared.roundId,
      }), this.cashoutApi, onChange);
      this.ticket = ticket;
      try { await ticket.start(); }
      catch (error) {
        // A temporary offer failure keeps the ticket client alive for its
        // background retry, including the original signed candidate.
        if (ticket.state !== "expired") {
          ticket.dispose();
          if (this.ticket === ticket) this.ticket = null;
        }
        throw error;
      }
      this.assertOpen();
    } finally { this.preparingCashout = false; }
  }

  async clickCashout(): Promise<unknown> {
    this.assertOpen();
    if (!this.ticket) throw new Error("V4 unbound cashout ticket is not prepared.");
    return this.ticket.click();
  }

  async cashoutStatus(): Promise<unknown> {
    this.assertOpen();
    if (!this.ticket) throw new Error("V4 unbound cashout ticket is not prepared.");
    return this.ticket.status();
  }

  dispose(): void {
    this.disposed = true;
    this.ticket?.dispose();
    this.ticket = null;
  }

  private assertOpen(): void {
    if (this.disposed) throw new Error("V4 unbound play flow is closed.");
  }
}
