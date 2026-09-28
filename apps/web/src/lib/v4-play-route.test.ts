import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { Keypair, PublicKey, type AccountInfo, type Connection }
  from "@solana/web3.js";
import { readV4PlayRoute } from "./v4-play-route.ts";

const programId = Keypair.generate().publicKey;
const owner = Keypair.generate().publicKey;
const referrer = Keypair.generate().publicKey;
const [address, bump] = PublicKey.findProgramAddressSync([
  Buffer.from("referral_binding"), owner.toBytes(),
], programId);
const genesisHash = "v4-binding-route-test";
const deployment = { review: { programId, genesisHash,
  reviewedProgramDataSha256: "a".repeat(64),
  reviewedIdlSha256: "b".repeat(64), idlBytes: new Uint8Array(),
  campaignIdHash: new Uint8Array(32), policyHash: new Uint8Array(32) },
  finalizedSlot: 100 };

function binding(): AccountInfo<Buffer> {
  const data = Buffer.alloc(81);
  createHash("sha256").update("account:ReferralBinding")
    .digest().copy(data, 0, 0, 8);
  owner.toBuffer().copy(data, 8);
  referrer.toBuffer().copy(data, 40);
  data.writeBigUInt64LE(90n, 72);
  data[80] = bump;
  return { data, owner: programId, executable: false,
    lamports: 1_000_000, rentEpoch: 0 };
}
function rpc(account: AccountInfo<Buffer> | null, slot = 110,
  genesis = genesisHash,
  confirmed: AccountInfo<Buffer> | null = account): Pick<Connection, "getGenesisHash" |
  "getMultipleAccountsInfoAndContext"> {
  return { getGenesisHash: async () => genesis,
    getMultipleAccountsInfoAndContext: async (keys, config) => {
      assert.equal(keys[0]?.toBase58(), address.toBase58());
      assert.ok(config && typeof config === "object");
      if (config.commitment === "finalized") {
        assert.deepEqual(config, { commitment: "finalized", minContextSlot: 100 });
        return { context: { slot }, value: [account] };
      }
      assert.deepEqual(config, { commitment: "confirmed", minContextSlot: slot });
      return { context: { slot: slot + 1 }, value: [confirmed] };
    } } as Pick<Connection, "getGenesisHash" |
      "getMultipleAccountsInfoAndContext">;
}

test("V4 route uses a finalized binding, and absence selects unbound", async () => {
  assert.equal(await readV4PlayRoute({ connection: rpc(null),
    deployment, owner }), "unbound");
  assert.equal(await readV4PlayRoute({ connection: rpc(binding()),
    deployment, owner }), "referral");
});

test("V4 route never treats a malformed or stale binding as absence", async () => {
  const foreign = binding();
  foreign.data[80] ^= 1;
  await assert.rejects(readV4PlayRoute({ connection: rpc(foreign),
    deployment, owner }), /binding differs/);
  const future = binding();
  future.data.writeBigUInt64LE(111n, 72);
  await assert.rejects(readV4PlayRoute({ connection: rpc(future),
    deployment, owner }), /binding differs/);
  await assert.rejects(readV4PlayRoute({ connection: rpc(null, 99),
    deployment, owner }), /account bank is invalid/);
  await assert.rejects(readV4PlayRoute({ connection: rpc(null, 110,
    "other-genesis"), deployment, owner }), /account bank is invalid/);
});

test("V4 route pauses an unbound wager while a new invite binding awaits finality", async () => {
  await assert.rejects(readV4PlayRoute({ connection: rpc(null, 110,
    genesisHash, binding()), deployment, owner }), /awaiting finality/);
});
