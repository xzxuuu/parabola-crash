import type { V4QuoteReview } from "./referral-v4-dual-rpc-quote.ts";
import type { V4SponsorPlacementExpected, V4SponsorPlacementPins }
  from "./referral-v4-sponsor-gateway.ts";
import { prepareV4SponsorPlacementV1, persistSignedV4SponsorPlacementV1,
  reconcileV4SponsorPlacementV1, type V4SponsorLifecycleRpcs }
  from "./referral-v4-sponsor-lifecycle.ts";
import { prepareV4UnboundPlacementV1, persistSignedV4UnboundPlacementV1 }
  from "./v4-unbound-play-lifecycle.ts";
import type { V4UnboundQuoteReview } from "./v4-unbound-play-quote.ts";
import type { V4UnboundPlacementExpected } from "./v4-unbound-play-placement.ts";
import { reserveVerifiedV4CloseFee, reconcileV4SponsorClose }
  from "./referral-v4-close-proof.ts";
import { sendPersistedV4SponsorPlacementV1, sendPersistedV4UnboundPlacementV1,
  type V4SponsorSendTransport } from "./referral-v4-sponsor-sender.ts";
import { sendPersistedV4SponsorCloseV1, type V4CloseRetryRpc }
  from "./referral-v4-close-retry.ts";
import { quoteV4PlayCashout, type V4CashoutReview }
  from "./referral-v4-cashout-quote.ts";
import { assertClaimedV4CashoutTicketWindow, SourceOnlyV4CashoutTicket }
  from "./referral-v4-cashout-ticket.ts";
import { reserveClaimedV4CashoutFee, verifyV4CashoutClickBalance }
  from "./referral-v4-cashout-lifecycle.ts";
import { sendFreshlySignedV4Cashout, sendPersistedV4Cashout }
  from "./referral-v4-cashout-retry.ts";
import { reconcileV4SponsorCashout }
  from "./referral-v4-cashout-proof.ts";
import type { V4CashoutExpected }
  from "./referral-v4-cashout-inspector.ts";
import { signPreparedV4PlacementWithLocalKey, signPreparedV4UnboundWithLocalKey,
  signReservedV4CloseWithLocalKey, signClaimedV4CashoutWithLocalKey }
  from "./referral-v4-sponsor-local-signer.ts";
import { proveV4SponsorPlacementAbsent, resolveProvenAbsentV4SponsorPlacement,
  proveV4UnboundPlacementAbsent, resolveProvenAbsentV4UnboundPlacement,
  type V4SponsorAbsenceRpc } from "./referral-v4-sponsor-absence.ts";
import { proveV4SponsorCloseAbsent, resolveProvenAbsentV4SponsorClose }
  from "./referral-v4-sponsor-close-absence.ts";
import { proveV4SponsorCashoutAbsent, resolveProvenAbsentV4SponsorCashout }
  from "./referral-v4-sponsor-cashout-absence.ts";
import type { V4SponsorLedger } from "./referral-v4-sponsor-ledger.ts";
import type { V4SponsorWorkerLock } from "./referral-v4-sponsor-worker-lock.ts";

/** Source-only Devnet coordination boundary. Its inputs come from trusted
 * server configuration; browser requests must not choose RPCs, pins, keys,
 * transport, or absence providers. No live V2 route imports this class. */
export class V4SponsorSerialWorker {
  private readonly ledger: V4SponsorLedger;
  private readonly lock: V4SponsorWorkerLock;
  private readonly keyPath: string;
  private readonly placementRpcs: V4SponsorLifecycleRpcs;
  private readonly closeRpcs: readonly [V4CloseRetryRpc, V4CloseRetryRpc];
  private readonly archivalRpcs: readonly [V4SponsorAbsenceRpc, V4SponsorAbsenceRpc];
  private readonly transport: V4SponsorSendTransport;
  private readonly guardedTransport: V4SponsorSendTransport = {
    sendRawTransaction: (bytes, options) => {
      try { this.lock.assertExclusive(this.ledger.journalPath!); }
      catch {
        this.ledger.halt("V4 worker ownership lost before broadcast; reconcile");
        throw new Error("V4 worker ownership lost before broadcast");
      }
      return this.transport.sendRawTransaction(bytes, options);
    },
  };

  constructor(
    ledger: V4SponsorLedger,
    lock: V4SponsorWorkerLock,
    keyPath: string,
    placementRpcs: V4SponsorLifecycleRpcs,
    closeRpcs: readonly [V4CloseRetryRpc, V4CloseRetryRpc],
    archivalRpcs: readonly [V4SponsorAbsenceRpc, V4SponsorAbsenceRpc],
    transport: V4SponsorSendTransport,
  ) {
    if (!ledger.journalPath) {
      throw new Error("V4 serial worker requires a persistent sponsor journal");
    }
    lock.assertHeld(ledger.journalPath);
    this.ledger = ledger;
    this.lock = lock;
    this.keyPath = keyPath;
    this.placementRpcs = placementRpcs;
    this.closeRpcs = closeRpcs;
    this.archivalRpcs = archivalRpcs;
    this.transport = transport;
  }

  private exclusive<T>(action: () => Promise<T> | T): Promise<T> {
    return this.lock.runExclusive(this.ledger.journalPath!, action);
  }

  /** One queue entry spans quote, reserve, sponsor signature, durable signed
   * bytes, receipt-first retry review, and broadcast. */
  place(raw: Uint8Array, pins: V4SponsorPlacementPins,
    expected: V4SponsorPlacementExpected, review: V4QuoteReview) {
    return this.exclusive(async () => {
      const handle = await prepareV4SponsorPlacementV1(this.ledger, raw, pins,
        expected, review, this.placementRpcs, Date.now());
      let bytes: Buffer;
      try {
        bytes = signPreparedV4PlacementWithLocalKey(this.ledger,
          this.lock, handle, this.keyPath);
      } catch {
        this.ledger.halt("V4 placement signer unavailable after reservation; reconcile");
        throw new Error("V4 placement could not be safely signed");
      }
      await persistSignedV4SponsorPlacementV1(handle, bytes, Date.now());
      return sendPersistedV4SponsorPlacementV1(this.ledger, handle.intentKey,
        this.placementRpcs, this.guardedTransport, Date.now(), this.lock);
    });
  }

  retryPlacement(intentKey: string) {
    return this.exclusive(() => sendPersistedV4SponsorPlacementV1(this.ledger,
      intentKey, this.placementRpcs, this.guardedTransport, Date.now(), this.lock));
  }

  /** Ordinary PlayBet sponsorship stays inside the same exclusive queue.
   * The route is source-only until its recovery and browser gates are ready. */
  placeUnbound(raw: Uint8Array, pins: V4SponsorPlacementPins,
    expected: V4UnboundPlacementExpected, review: V4UnboundQuoteReview) {
    return this.exclusive(async () => {
      const handle = await prepareV4UnboundPlacementV1(this.ledger, raw,
        pins, expected, review, this.placementRpcs, Date.now());
      let bytes: Buffer;
      try {
        bytes = signPreparedV4UnboundWithLocalKey(this.ledger,
          this.lock, handle, this.keyPath);
      } catch {
        this.ledger.halt("V4 unbound signer unavailable after reservation; reconcile");
        throw new Error("V4 unbound placement could not be safely signed");
      }
      await persistSignedV4UnboundPlacementV1(handle, bytes, Date.now());
      return sendPersistedV4UnboundPlacementV1(this.ledger, handle.intentKey,
        this.placementRpcs, this.guardedTransport, Date.now(), this.lock);
    });
  }

  retryUnboundPlacement(intentKey: string) {
    return this.exclusive(() => sendPersistedV4UnboundPlacementV1(this.ledger,
      intentKey, this.placementRpcs, this.guardedTransport, Date.now(), this.lock));
  }

  reconcilePlacement(intentKey: string) {
    return this.exclusive(() => reconcileV4SponsorPlacementV1(this.ledger,
      intentKey, this.placementRpcs));
  }

  /** `message` must be constructed by trusted engine code. The dual-RPC
   * quote checks the exact close ABI, payer, terminal PlayBet, fee, and code. */
  closeSponsoredBet(placementKey: string, message: Buffer) {
    const closeMessage = Buffer.from(message);
    return this.exclusive(async () => {
      const [primary, audit] = this.closeRpcs;
      const admitted = await reserveVerifiedV4CloseFee(this.ledger, placementKey,
        closeMessage, primary, audit, "devnet", Date.now());
      let bytes: Buffer;
      try {
        bytes = signReservedV4CloseWithLocalKey(this.ledger, this.lock,
          admitted, closeMessage, this.keyPath);
      } catch {
        this.ledger.halt("V4 close signer unavailable after reservation; reconcile");
        throw new Error("V4 close could not be safely signed");
      }
      try {
        const heights = await Promise.all(this.closeRpcs.map((rpc) =>
          rpc.getBlockHeight("processed")));
        if (heights.some((height) => !Number.isSafeInteger(height) || height < 0) ||
            Math.abs(heights[0]! - heights[1]!) > 2) {
          throw new Error("V4 close processed heights disagree before persistence");
        }
        this.ledger.recordSignedClose(admitted.key, bytes, {
          nowMs: Date.now(), observedBlockHeight: BigInt(Math.max(...heights)),
        });
      } catch {
        // A signature already exists in process memory. Keep all reservations
        // held and require manual reconciliation rather than signing again.
        this.ledger.halt("V4 close signature was not durably persisted; reconcile");
        throw new Error("V4 close signature could not be safely persisted");
      }
      return sendPersistedV4SponsorCloseV1(this.ledger, admitted.key, primary,
        audit, "devnet", this.guardedTransport, Date.now(), this.lock);
    });
  }

  retryClose(closeKey: string) {
    return this.exclusive(() => sendPersistedV4SponsorCloseV1(this.ledger,
      closeKey, this.closeRpcs[0], this.closeRpcs[1], "devnet",
      this.guardedTransport, Date.now(), this.lock));
  }

  reconcileClose(closeKey: string) {
    return this.exclusive(() => reconcileV4SponsorClose(this.ledger,
      closeKey, this.closeRpcs[0], this.closeRpcs[1], "devnet"));
  }

  /** Background read-only preparation must not occupy the sponsor signing
   * queue and delay another player's cashout click. The background owner must
   * refresh tickets before their blockhash gets old. */
  prepareCashoutTicket(raw: Uint8Array, pins: V4SponsorPlacementPins,
    expected: V4CashoutExpected, review: V4CashoutReview) {
    const candidate = Buffer.from(raw);
    return quoteV4PlayCashout(candidate, pins, expected, review, this.closeRpcs,
      (timing) => { process.stderr.write(JSON.stringify(timing) + "\n"); })
      .then((quote) => new SourceOnlyV4CashoutTicket(quote, candidate));
  }

  /** One click stays inside the queue through trusted tip read, ticket claim,
   * fee reservation, durable signature, and exact-byte first broadcast. */
  cashout(placementKey: string, ticket: SourceOnlyV4CashoutTicket) {
    return this.exclusive(async () => {
      const [slots, heights] = await Promise.all([
        Promise.all(this.closeRpcs.map((rpc) => rpc.getSlot("processed"))),
        Promise.all(this.closeRpcs.map((rpc) => rpc.getBlockHeight("processed"))),
      ]);
      if ([...slots, ...heights].some((value) =>
            !Number.isSafeInteger(value) || value < 0) ||
          Math.abs(slots[0]! - slots[1]!) > 2 ||
          Math.abs(heights[0]! - heights[1]!) > 2) {
        throw new Error("V4 cashout click-time RPC tips disagree");
      }
      const tipSlot = BigInt(Math.max(...slots));
      const tipHeight = BigInt(Math.max(...heights));
      const claim = ticket.claim(tipSlot, tipHeight);
      const clickBalance = await verifyV4CashoutClickBalance(this.ledger,
        this.closeRpcs, tipSlot, this.lock);
      const elapsedSlots = clickBalance.contextSlot > tipSlot
        ? clickBalance.contextSlot - tipSlot : 0n;
      const checkedHeight = tipHeight + elapsedSlots;
      // Block height can rise by at most one per slot. This upper bound avoids
      // spending a fee on a ticket that expired during the code/balance read.
      assertClaimedV4CashoutTicketWindow(claim, clickBalance.contextSlot,
        checkedHeight);
      const valid = await Promise.all(this.closeRpcs.map((rpc) =>
        rpc.isBlockhashValid(claim.quote.inspected.recentBlockhash, {
          commitment: "processed",
          minContextSlot: Number(clickBalance.contextSlot),
        })));
      if (valid.some((view) => !view.value ||
          !Number.isSafeInteger(view.context.slot) ||
          BigInt(view.context.slot) < clickBalance.contextSlot)) {
        throw new Error("V4 cashout signed blockhash expired before fee reservation");
      }
      const handle = reserveClaimedV4CashoutFee(this.ledger,
        placementKey, claim, clickBalance, Date.now(), this.lock);
      let bytes: Buffer;
      try {
        bytes = signClaimedV4CashoutWithLocalKey(this.ledger, this.lock,
          handle, this.keyPath, { nowMs: Date.now(),
            observedBlockHeight: checkedHeight });
      } catch {
        this.ledger.halt("V4 cashout signer unavailable after reservation; reconcile");
        throw new Error("V4 cashout could not be safely signed");
      }
      return sendFreshlySignedV4Cashout(this.ledger, handle.admission.key,
        bytes, clickBalance, checkedHeight,
        this.guardedTransport, Date.now(), this.lock);
    });
  }

  retryCashout(cashoutKey: string) {
    return this.exclusive(() => sendPersistedV4Cashout(this.ledger,
      cashoutKey, this.closeRpcs[0], this.closeRpcs[1], "devnet",
      this.guardedTransport, Date.now(), this.lock));
  }

  reconcileCashout(cashoutKey: string) {
    return this.exclusive(() => reconcileV4SponsorCashout(this.ledger,
      cashoutKey, this.closeRpcs[0], this.closeRpcs[1], "devnet",
      Date.now(), this.lock));
  }

  /** The two full archival streams and the durable journal transition stay
   * inside one queue entry. A failed scan leaves the journal halted. */
  proveAndResolvePlacementAbsent(intentKey: string) {
    return this.exclusive(async () => {
      const proof = await proveV4SponsorPlacementAbsent(this.ledger, intentKey,
        this.archivalRpcs[0], this.archivalRpcs[1], this.lock);
      this.lock.assertHeld(this.ledger.journalPath!);
      return resolveProvenAbsentV4SponsorPlacement(this.ledger, proof, this.lock);
    });
  }

  proveAndResolveUnboundPlacementAbsent(intentKey: string) {
    return this.exclusive(async () => {
      const proof = await proveV4UnboundPlacementAbsent(this.ledger, intentKey,
        this.archivalRpcs[0], this.archivalRpcs[1], this.lock);
      this.lock.assertHeld(this.ledger.journalPath!);
      return resolveProvenAbsentV4UnboundPlacement(this.ledger, proof, this.lock);
    });
  }

  proveAndResolveCloseAbsent(closeKey: string) {
    return this.exclusive(async () => {
      const proof = await proveV4SponsorCloseAbsent(this.ledger, closeKey,
        this.archivalRpcs[0], this.archivalRpcs[1], this.lock);
      this.lock.assertHeld(this.ledger.journalPath!);
      resolveProvenAbsentV4SponsorClose(this.ledger, proof, Date.now(), this.lock);
      return proof;
    });
  }

  proveAndResolveCashoutAbsent(cashoutKey: string) {
    return this.exclusive(async () => {
      const proof = await proveV4SponsorCashoutAbsent(this.ledger, cashoutKey,
        this.archivalRpcs[0], this.archivalRpcs[1], this.lock);
      this.lock.assertHeld(this.ledger.journalPath!);
      resolveProvenAbsentV4SponsorCashout(this.ledger, proof, Date.now(), this.lock);
      return proof;
    });
  }
}
