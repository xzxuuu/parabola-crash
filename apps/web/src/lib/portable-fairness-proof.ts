/** Portable account snapshots for independent arithmetic checks. They are
 * evidence returned by this site's RPC, not Solana inclusion proofs. */
export type PortableAccountInput = {
  role: "round" | "bet";
  address: string;
  owner: string;
  data: Uint8Array;
  contextSlot: number;
};

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export function portableFairnessProofJson(input: {
  kind: "round" | "bet";
  networkHint: string;
  genesisHash: string | null;
  programId: string;
  accounts: PortableAccountInput[];
  inputs: Record<string, JsonValue>;
  check: Record<string, JsonValue>;
}): string {
  if (input.accounts.length !== (input.kind === "round" ? 1 : 2) ||
      input.accounts[0].role !== (input.kind === "round" ? "round" : "bet") ||
      (input.kind === "bet" && input.accounts[1].role !== "round") ||
      input.accounts.some((account) => !Number.isSafeInteger(account.contextSlot) ||
        account.contextSlot < 0 || account.data.length === 0)) {
    throw new Error("portable fairness proof account evidence is incomplete");
  }
  return JSON.stringify({
    format: "parabola-crash-proof-v1",
    kind: input.kind,
    source: { rpc: "site-configured-proxy", commitment: "finalized",
      networkHint: input.networkHint, reportedGenesisHash: input.genesisHash },
    programId: input.programId,
    accounts: input.accounts.map((account) => ({
      role: account.role, address: account.address, owner: account.owner,
      contextSlot: account.contextSlot,
      dataBase64: btoa(String.fromCharCode(...account.data)),
    })),
    inputs: input.inputs,
    check: input.check,
  });
}
