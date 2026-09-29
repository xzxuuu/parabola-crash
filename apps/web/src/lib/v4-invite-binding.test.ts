import assert from "node:assert/strict";
import test from "node:test";
import { Keypair, PublicKey, type Connection } from "@solana/web3.js";
import { referralBindingPda } from "./referral-onchain.ts";
import { readReviewedV4ReferralBinding } from "./v4-invite-binding.ts";
import type { V4DeploymentReview } from "./v4-game-activation.ts";

const programId = Keypair.generate().publicKey;
const owner = Keypair.generate().publicKey;
const referrer = Keypair.generate().publicKey;
const genesisHash = "reviewed-local-genesis";

function bindingAccount(): Uint8Array {
  const data = new Uint8Array(81);
  data.set([22, 207, 5, 244, 67, 215, 130, 156], 0);
  data.set(owner.toBytes(), 8);
  data.set(referrer.toBytes(), 40);
  new DataView(data.buffer).setBigUint64(72, 400n, true);
  data[80] = referralBindingPda(programId, owner)[1];
  return data;
}

function rpc(value: Uint8Array | null, network = genesisHash) {
  return {
    getGenesisHash: async () => network,
    getAccountInfoAndContext: async (address: PublicKey, commitment: string) => {
      assert.equal(address.toBase58(), referralBindingPda(programId, owner)[0].toBase58());
      assert.equal(commitment, "finalized");
      return { context: { slot: 500 }, value: value
        ? { data: value, owner: programId, executable: false } : null };
    },
  } as unknown as Pick<Connection, "getGenesisHash" | "getAccountInfoAndContext" |
    "getMultipleAccountsInfoAndContext">;
}

const review = async (): Promise<V4DeploymentReview> =>
  ({ review: { programId, genesisHash }, finalizedSlot: 500 } as unknown as V4DeploymentReview);

test("reviewed V4 binding remains readable without an invite service", async () => {
  const binding = await readReviewedV4ReferralBinding(rpc(bindingAccount()), owner, review);
  assert.equal(binding?.referrer, referrer.toBase58());
  assert.equal(binding?.finalizedThroughSlot, "500");
  assert.equal(await readReviewedV4ReferralBinding(rpc(null), owner, review), null);
  await assert.rejects(readReviewedV4ReferralBinding(rpc(bindingAccount(), "other"),
    owner, review), /network changed/);
});
