import type { Idl } from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";

export type PlayCapability = {
  version: 2;
  enabled: boolean;
  reason: string;
  programId: string;
  genesisHash: string;
  sponsor: string;
};

const requiredInstructions = [
  "fund_and_authorize_play", "fund_play", "authorize_play_session", "revoke_play_session",
  "withdraw_play", "place_play_bet", "request_play_cashout", "settle_play_bet", "refund_play_bet",
];
const requiredAccounts = ["PlayAccount", "PlaySession", "PlayBet"];
const clientInstructionShape: Record<string, {
  accounts: string[];
  args: string[];
  discriminator: number[];
}> = {
  fund_and_authorize_play: {
    accounts: ["play", "session", "owner", "system_program"],
    args: ["amount:u64", "delegate:pubkey", "expires_at_slot:u64", "max_stake:u64", "max_cumulative_stake:u64"],
    discriminator: [238, 199, 245, 76, 79, 193, 56, 178],
  },
  fund_play: {
    accounts: ["play", "owner", "system_program"], args: ["amount:u64"],
    discriminator: [53, 129, 183, 14, 75, 66, 85, 164],
  },
  authorize_play_session: {
    accounts: ["play", "session", "owner", "system_program"],
    args: ["delegate:pubkey", "expires_at_slot:u64", "max_stake:u64", "max_cumulative_stake:u64"],
    discriminator: [143, 196, 5, 219, 25, 44, 196, 146],
  },
  revoke_play_session: {
    accounts: ["session", "owner"], args: [],
    discriminator: [217, 179, 199, 42, 232, 246, 84, 118],
  },
  withdraw_play: {
    accounts: ["play", "owner"], args: ["amount:u64"],
    discriminator: [198, 28, 206, 56, 205, 90, 164, 242],
  },
  place_play_bet: {
    accounts: ["vault", "round", "play", "session", "play_bet", "delegate", "sponsor", "system_program"],
    args: ["stake:u64", "max_cashout_bps:u32"],
    discriminator: [35, 181, 137, 113, 71, 78, 155, 34],
  },
  request_play_cashout: {
    accounts: ["round", "play_bet", "session", "authority", "sponsor"], args: [],
    discriminator: [238, 71, 19, 198, 150, 115, 249, 1],
  },
};

export function parsePlayCapability(value: unknown): PlayCapability {
  if (!value || typeof value !== "object") throw new Error("Play Balance relay returned an invalid capability response.");
  const item = value as Record<string, unknown>;
  if (item.version !== 2 || typeof item.enabled !== "boolean") {
    throw new Error("Play Balance relay returned an incomplete capability response.");
  }
  // An unavailable deployment may have no sponsor configured yet. Its reason
  // can be shown without treating empty addresses as an enabled capability.
  if (!item.enabled) return {
    version: 2, enabled: false, reason: typeof item.reason === "string" ? item.reason : "",
    programId: typeof item.programId === "string" ? item.programId : "",
    genesisHash: typeof item.genesisHash === "string" ? item.genesisHash : "",
    sponsor: typeof item.sponsor === "string" ? item.sponsor : "",
  };
  if (typeof item.programId !== "string" || typeof item.genesisHash !== "string" || typeof item.sponsor !== "string") {
    throw new Error("Play Balance relay returned an incomplete capability response.");
  }
  try { new PublicKey(item.programId); new PublicKey(item.sponsor); }
  catch { throw new Error("Play Balance relay returned an invalid program or sponsor address."); }
  if (!item.genesisHash.trim()) throw new Error("Play Balance relay did not identify its Solana network.");
  return {
    version: 2, enabled: item.enabled, reason: typeof item.reason === "string" ? item.reason : "",
    programId: item.programId, genesisHash: item.genesisHash, sponsor: item.sponsor,
  };
}

/** Validate the preview ABI independently of its localnet fixture address. */
export function assertPlayIdl(idl: Idl): void {
  for (const name of requiredInstructions) {
    if (!idl.instructions.some((instruction) => instruction.name === name)) {
      throw new Error("The served program IDL does not include Play Balance. Wait for the V2 deployment.");
    }
  }
  for (const name of requiredAccounts) {
    if (!idl.accounts?.some((account) => account.name === name)) {
      throw new Error("The served program IDL does not include Play Balance accounts.");
    }
  }
  for (const [name, shape] of Object.entries(clientInstructionShape)) {
    const instruction = idl.instructions.find((item) => item.name === name)!;
    if (JSON.stringify(instruction.accounts.map((account) => account.name)) !== JSON.stringify(shape.accounts) ||
      JSON.stringify(instruction.args.map((arg) => `${arg.name}:${String(arg.type)}`)) !== JSON.stringify(shape.args) ||
      JSON.stringify(instruction.discriminator) !== JSON.stringify(shape.discriminator)) {
      throw new Error(`The served Play Balance IDL has an unexpected ${name} instruction layout.`);
    }
  }
}

export function assertPlayCapability(capability: PlayCapability, programId: PublicKey, genesisHash: string): PublicKey {
  if (!capability.enabled) throw new Error(capability.reason || "Play Balance is unavailable on this deployment.");
  if (capability.programId !== programId.toBase58() || capability.genesisHash !== genesisHash) {
    throw new Error("Play Balance relay, wallet RPC, and configured program do not match.");
  }
  return new PublicKey(capability.sponsor);
}

/** Bind the validated ABI to a deployment only after relay and RPC identities agree. */
export function bindPlayPreviewIdl(idl: Idl, capability: PlayCapability, programId: PublicKey, genesisHash: string): Idl {
  assertPlayCapability(capability, programId, genesisHash);
  assertPlayIdl(idl);
  return { ...idl, address: programId.toBase58() };
}

let previewIdlPromise: Promise<Idl> | null = null;

/** Served separately from the V1 IDL; used only after the relay verifies V2 deployment. */
export function loadPlayPreviewIdl(): Promise<Idl> {
  if (!previewIdlPromise) {
    previewIdlPromise = fetch("/idl/crash_bankroll.v2.preview.json", { cache: "force-cache" })
      .then((response) => {
        if (!response.ok) throw new Error("The Play Balance preview IDL is unavailable.");
        return response.json() as Promise<Idl>;
      })
      .catch((cause) => { previewIdlPromise = null; throw cause; });
  }
  return previewIdlPromise;
}
