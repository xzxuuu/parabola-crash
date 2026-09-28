import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { Keypair, PublicKey, type AccountInfo, type Connection }
  from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "../src/cluster.ts";
import { createSourceOnlyV4PlacementWitnessResolver,
  createSourceOnlyV4UnboundWitnessResolver }
  from "../src/referral-v4-placement-witness.ts";

const program = new PublicKey(DEVNET_PROGRAM_ID);
const hash = (value: string) => createHash("sha256").update(value).digest();
const pda = (name: string, ...seeds: Uint8Array[]) =>
  PublicKey.findProgramAddressSync([Buffer.from(name), ...seeds], program);
const putKey = (data: Buffer, at: number, value: PublicKey) =>
  value.toBuffer().copy(data, at);
const put64 = (data: Buffer, at: number, value: bigint) =>
  data.writeBigUInt64LE(value, at);
function account(name: string, size: number, bump: number): AccountInfo<Buffer> {
  const data = Buffer.alloc(size);
  hash(`account:${name}`).subarray(0, 8).copy(data);
  data[size - 1] = bump;
  return { data, executable: false, owner: program,
    lamports: 1_000_000, rentEpoch: 0 };
}

function fixture(roundId = 8n) {
  const owner = Keypair.generate().publicKey;
  const referrer = Keypair.generate().publicKey;
  const campaignIdHash = hash("placement witness campaign");
  const policyHash = hash("placement witness policy");
  const vault = pda("vault")[0];
  const [routerAddress, routerBump] = pda("referral_router_v4",
    vault.toBuffer());
  const [escrowAddress, escrowBump] = pda("referral_escrow_v4",
    campaignIdHash);
  const [bindingAddress, bindingBump] = pda("referral_binding",
    owner.toBuffer());
  const seed = Buffer.alloc(8);
  seed.writeBigUInt64LE(roundId);
  const [roundAddress, roundBump] = pda("round", seed);
  const router = account("ReferralRouterV4", 73, routerBump);
  putKey(router.data, 8, vault);
  putKey(router.data, 40, escrowAddress);
  const escrow = account("ReferralEscrowV4", 318, escrowBump);
  putKey(escrow.data, 8, vault);
  campaignIdHash.copy(escrow.data, 104);
  policyHash.copy(escrow.data, 136);
  put64(escrow.data, 168, 80n);
  put64(escrow.data, 176, 100n);
  put64(escrow.data, 300, 80n);
  escrow.data[316] = 1;
  const binding = account("ReferralBinding", 81, bindingBump);
  putKey(binding.data, 8, owner);
  putKey(binding.data, 40, referrer);
  put64(binding.data, 72, 90n);
  const round = account("Round", 191, roundBump);
  putKey(round.data, 8, vault);
  put64(round.data, 40, roundId);
  put64(round.data, 48, 130n);
  put64(round.data, 56, 250n);
  const commitment = hash("sealed witness round");
  commitment.copy(round.data, 64);
  const keys = [routerAddress, escrowAddress, bindingAddress, roundAddress];
  const accounts = [router, escrow, binding, round];
  let genesis = DEVNET_GENESIS_HASH;
  let head = 101;
  const rpc = { rpcEndpoint: "https://primary.example/rpc",
    async getGenesisHash() { return genesis; },
    async getSlot() { return head; },
    async getMultipleAccountsInfoAndContext(requested: PublicKey[]) {
      assert.deepEqual(requested.map((key) => key.toBase58()),
        keys.map((key) => key.toBase58()));
      return { context: { slot: 100 }, value: accounts };
    },
  } as unknown as Pick<Connection, "rpcEndpoint" | "getGenesisHash" |
    "getMultipleAccountsInfoAndContext" | "getSlot">;
  const resolve = createSourceOnlyV4PlacementWitnessResolver({ rpc,
    campaignIdHash, policyHash });
  return { owner, referrer, roundId, commitment, accounts, resolve,
    setGenesis: (value: string) => { genesis = value; },
    setHead: (value: number) => { head = value; } };
}

test("server witness takes immutable referral and round facts from chain accounts", async () => {
  const f = fixture(0n);
  const witness = await f.resolve(f.owner, f.roundId);
  assert.equal(witness.referrer.toBase58(), f.referrer.toBase58());
  assert.equal(witness.epochIndex, 0n);
  assert.equal(witness.roundStartSlot, 130n);
  assert.equal(witness.roundEndSlot, 250n);
  assert.deepEqual(Buffer.from(witness.seedCommitment), f.commitment);
});

test("server witness rejects changed binding, campaign, round and lagging RPC", async () => {
  const cases: Array<(accounts: AccountInfo<Buffer>[]) => void> = [
    (accounts) => { putKey(accounts[2]!.data, 40, Keypair.generate().publicKey);
      put64(accounts[2]!.data, 72, 101n); },
    (accounts) => { hash("wrong policy").copy(accounts[1]!.data, 136); },
    (accounts) => { accounts[3]!.data[189] = 1; },
    (accounts) => { put64(accounts[3]!.data, 48, 103n); },
    (accounts) => { putKey(accounts[0]!.data, 40,
      Keypair.generate().publicKey); },
  ];
  for (const mutate of cases) {
    const f = fixture();
    mutate(f.accounts);
    await assert.rejects(f.resolve(f.owner, f.roundId));
  }
  const f = fixture();
  f.setGenesis("wrong cluster");
  await assert.rejects(f.resolve(f.owner, f.roundId), /network/);
  f.setGenesis(DEVNET_GENESIS_HASH);
  f.setHead(120);
  await assert.rejects(f.resolve(f.owner, f.roundId), /fallen behind/);
});

test("unbound witness requires an absent binding and a fresh eligible round", async () => {
  const owner = Keypair.generate().publicKey;
  const roundId = 0n;
  const vault = pda("vault")[0];
  const [roundAddress, bump] = pda("round", Buffer.alloc(8));
  const bindingAddress = pda("referral_binding", owner.toBuffer())[0];
  const round = account("Round", 191, bump);
  putKey(round.data, 8, vault);
  put64(round.data, 40, roundId);
  put64(round.data, 48, 130n);
  put64(round.data, 56, 250n);
  const commitment = hash("unbound round");
  commitment.copy(round.data, 64);
  let binding: AccountInfo<Buffer> | null = null;
  let head = 101;
  const rpc = { rpcEndpoint: "https://primary.example/rpc",
    async getGenesisHash() { return DEVNET_GENESIS_HASH; },
    async getSlot() { return head; },
    async getMultipleAccountsInfoAndContext(keys: PublicKey[]) {
      assert.deepEqual(keys.map((key) => key.toBase58()),
        [roundAddress, bindingAddress].map((key) => key.toBase58()));
      return { context: { slot: 100 }, value: [round, binding] };
    },
  } as unknown as Pick<Connection, "rpcEndpoint" | "getGenesisHash" |
    "getMultipleAccountsInfoAndContext" | "getSlot">;
  const resolve = createSourceOnlyV4UnboundWitnessResolver({ rpc });
  const witness = await resolve(owner, roundId);
  assert.equal(witness.roundStartSlot, 130n);
  assert.deepEqual(Buffer.from(witness.seedCommitment), commitment);
  head = 110;
  put64(round.data, 48, 113n);
  await assert.rejects(resolve(owner, roundId), /ineligible/,
    "the newer tip must close a window even when the account bank is older");
  put64(round.data, 48, 130n);
  head = 101;
  binding = account("ReferralBinding", 81, 0);
  await assert.rejects(resolve(owner, roundId), /binding snapshot/);
  binding = null;
  round.data[189] = 1;
  await assert.rejects(resolve(owner, roundId), /ineligible/);
  round.data[189] = 0;
  head = 120;
  await assert.rejects(resolve(owner, roundId), /fell behind/);
});

test("unbound witness rereads a lagging bank at the observed processed floor", async () => {
  const owner = Keypair.generate().publicKey;
  const roundId = 0n;
  const vault = pda("vault")[0];
  const [roundAddress, bump] = pda("round", Buffer.alloc(8));
  const bindingAddress = pda("referral_binding", owner.toBuffer())[0];
  const round = account("Round", 191, bump);
  putKey(round.data, 8, vault);
  put64(round.data, 40, roundId);
  put64(round.data, 48, 130n);
  put64(round.data, 56, 250n);
  const commitment = hash("reread sealed round");
  commitment.copy(round.data, 64);
  const floors: Array<number | undefined> = [];
  const rpc = {
    rpcEndpoint: "https://primary.example/rpc",
    getGenesisHash: async () => DEVNET_GENESIS_HASH,
    getSlot: async () => 120,
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[], config: {
      commitment: string; minContextSlot?: number }) => {
      assert.deepEqual(keys.map((key) => key.toBase58()),
        [roundAddress, bindingAddress].map((key) => key.toBase58()));
      floors.push(config.minContextSlot);
      return { context: { slot: floors.length === 1 ? 100 : 120 },
        value: [round, null] };
    },
  } as unknown as Pick<Connection, "rpcEndpoint" | "getGenesisHash" |
    "getMultipleAccountsInfoAndContext" | "getSlot">;
  const witness = await createSourceOnlyV4UnboundWitnessResolver({ rpc })(owner,
    roundId);
  assert.equal(witness.roundStartSlot, 130n);
  assert.deepEqual(floors, [undefined, 120]);
});
