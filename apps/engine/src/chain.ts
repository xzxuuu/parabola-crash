import type { VaultSnapshot } from "./api.ts";

export interface ChainVault extends VaultSnapshot {
  /** Round number selected by the program for the next open_round call. */
  nextRoundId: string;
  chainRequiresRotation: boolean;
  operatorBondLamports: string;
  stakerNavLamports: string;
  totalBetLamports: string;
}

export interface ChainRound {
  address: string;
  id: string;
  /** Confirmed RPC context for scans that must not precede this account read. */
  contextSlot?: string;
  commitment: string;
  startSlot: string;
  endSlot: string;
  status: "open" | "revealed" | "cancelled";
  entropySlotHash: string | null;
  seedHex: string | null;
  crashMultiplierBps: number | null;
  /** Cumulative wagers for this round; remains after settlement. */
  totalStakes: string;
  outstandingBets: string;
}

export interface ChainBet {
  address: string;
  roundId: string;
  player: string;
  nonce: string;
  /** V1 wallet bets omit kind; V2 player-balance bets use their own PDA. */
  kind?: "wallet" | "play";
}

export interface ChainExitGuard {
  address: string;
  nextRoundEarliestSlot: string;
}

/**
 * All mutating methods must wait for confirmed on-chain state before resolving.
 * The operator only opens rounds. Capture, reveal and expiry are permissionless.
 * This gateway does not accept wagers or cashout requests; V1 wallet actions
 * and the separately scoped V2 play sponsor submit them. Settlement is a
 * permissionless post-round crank using on-chain Bet and PlayBet accounts.
 */
export interface ChainGateway {
  readVault(): Promise<ChainVault>;
  readExitGuard(minContextSlot?: string): Promise<ChainExitGuard | null>;
  readRound(id: string, commitment?: "confirmed" | "finalized", minContextSlot?: string): Promise<ChainRound | null>;
  openRound(roundId: string, startSlot: string, durationSlots: number): Promise<string>;
  captureEntropy(roundId: string): Promise<string>;
  revealRound(roundId: string, seed: Uint8Array): Promise<string>;
  expireRound(roundId: string): Promise<string>;
  listUnsettledBets(roundId: string, limit: number, minContextSlot?: string): Promise<ChainBet[]>;
  settleBet(roundId: string, player: string, nonce: string, kind?: ChainBet["kind"]): Promise<string>;
  refundBet(roundId: string, player: string, nonce: string, kind?: ChainBet["kind"]): Promise<string>;
  settleBets(roundId: string, bets: ChainBet[]): Promise<string>;
  refundBets(roundId: string, bets: ChainBet[]): Promise<string>;
}
