/** Source-only referral award worker. It is a separate, finite-balance fee
 * payer from both the game operator and sponsor. The live V2 entry point and
 * default package scripts do not invoke it. */
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Connection, PublicKey } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "./cluster.ts";
import { SourceOnlyV4AwardKeeper }
  from "./referral-v4-award-keeper.ts";
import { runV4AwardLoopBatch, V4_AWARD_CATCHUP_DELAY_MS }
  from "./referral-v4-award-loop.ts";
import { V4AwardScanState } from "./referral-v4-award-scan-state.ts";
import { SourceOnlyV4AwardSender, bootstrapV4AwardJournal,
  type V4AwardSenderIdentity }
  from "./referral-v4-award-sender.ts";
import { verifySourceOnlyV4DeploymentPair }
  from "./referral-v4-deployment-gate.ts";
import { boundedRpcFetchMiddleware, loadOperator } from "./solana.ts";
import { loadV4EngineConfig } from "./v4-engine-config.ts";

const U64_MAX = (1n << 64n) - 1n;
function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}
function privateKey(path: string) {
  const file = lstatSync(path);
  const parent = lstatSync(dirname(path));
  if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1 ||
      (file.mode & 0o077) !== 0 || !parent.isDirectory() ||
      parent.isSymbolicLink() || (parent.mode & 0o077) !== 0) {
    throw new Error("V4 award keeper key and directory must be owner-only");
  }
  return loadOperator(path);
}
function rpc(url: string): Connection {
  if (new URL(url).protocol !== "https:") {
    throw new Error("V4 award keeper requires HTTPS Devnet RPCs");
  }
  return new Connection(url, { commitment: "finalized",
    disableRetryOnRateLimit: true,
    fetchMiddleware: boundedRpcFetchMiddleware() });
}
function diagnostic(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/https?:\/\/[^\s"']+/g, "[RPC endpoint]");
}
function epoch(value: string): bigint {
  if (!/^(0|[1-9][0-9]*)$/.test(value) || BigInt(value) > U64_MAX) {
    throw new Error("V4 award epoch index must be a canonical u64");
  }
  return BigInt(value);
}

async function maxCurrentEpoch(providers: readonly [Connection, Connection],
  program: PublicKey, escrow: PublicKey,
  campaignIdHash: Uint8Array, policyHash: Uint8Array): Promise<bigint | null> {
  const [snapshots, heads] = await Promise.all([
    Promise.all(providers.map((client) =>
      client.getMultipleAccountsInfoAndContext([escrow], "finalized"))),
    Promise.all(providers.map((client) => client.getSlot("finalized"))),
  ]);
  const a = snapshots[0].value[0];
  const b = snapshots[1].value[0];
  const disc = createHash("sha256").update("account:ReferralEscrowV4")
    .digest().subarray(0, 8);
  if (!a || !b || a.executable || b.executable ||
      !a.owner.equals(program) || !b.owner.equals(program) ||
      a.data.length !== 318 || b.data.length !== 318 ||
      !a.data.equals(b.data) ||
      !a.data.subarray(0, 8).equals(disc) ||
      !a.data.subarray(104, 136).equals(Buffer.from(campaignIdHash)) ||
      !a.data.subarray(136, 168).equals(Buffer.from(policyHash)) ||
      heads.some((slot, index) => !Number.isSafeInteger(slot) ||
        slot < snapshots[index].context.slot)) {
    throw new Error("V4 award epoch window differs between finalized providers");
  }
  const starts = a.data.readBigUInt64LE(168);
  const length = a.data.readBigUInt64LE(176);
  if (length === 0n || a.data[316] > 3) {
    throw new Error("V4 award epoch policy is invalid");
  }
  const head = BigInt(Math.min(...heads));
  return head < starts ? null : (head - starts) / length;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const mode = args[0];
  if (!["--bootstrap", "--loop", "--once", "--recover",
      "--reconcile", "--recover-witness"].includes(mode) ||
      (["--once", "--recover", "--reconcile"].includes(mode) ? args.length !== 2 :
        args.length !== 1)) {
    throw new Error("use --bootstrap, --once <epoch-index>, --recover <signature>, --reconcile <signature>, --recover-witness, or --loop");
  }
  const config = loadV4EngineConfig(resolve(required("ENGINE_V4_CONFIG_PATH")));
  const journalPath = resolve(required("ENGINE_V4_AWARD_JOURNAL_PATH"));
  const payer = privateKey(resolve(required("ENGINE_V4_AWARD_KEEPER_KEYPAIR")));
  const operator = privateKey(resolve(required("ENGINE_OPERATOR_KEYPAIR")));
  if (payer.publicKey.equals(operator.publicKey) ||
      payer.publicKey.toBase58() === config.sponsor) {
    throw new Error("V4 award fee payer must differ from game operator and sponsor");
  }
  const program = new PublicKey(DEVNET_PROGRAM_ID);
  const escrow = PublicKey.findProgramAddressSync([
    Buffer.from("referral_escrow_v4"), Buffer.from(config.campaignIdHash),
  ], program)[0];
  const identity: V4AwardSenderIdentity = {
    programId: DEVNET_PROGRAM_ID, genesisHash: DEVNET_GENESIS_HASH,
    programDataSha256: config.programDataSha256,
    idlSha256: createHash("sha256").update(config.idlBytes).digest("hex"),
    escrow: escrow.toBase58(), payer: payer.publicKey.toBase58(),
  };
  if (mode === "--bootstrap") {
    bootstrapV4AwardJournal(journalPath, identity);
    process.stdout.write(JSON.stringify({ event: "v4_award_journal_bootstrapped",
      payer: identity.payer, escrow: identity.escrow }) + "\n");
    return;
  }
  const providers = [rpc(required("ENGINE_RPC_URL")),
    rpc(required("ENGINE_V4_AUDIT_RPC_URL"))] as const;
  const assertDeployment = async () => {
    await verifySourceOnlyV4DeploymentPair({ providers,
      programDataSha256: config.programDataSha256,
      idlBytes: config.idlBytes });
  };
  await assertDeployment();
  const planner = new SourceOnlyV4AwardKeeper({ providers, program,
    idlBytes: config.idlBytes, campaignIdHash: config.campaignIdHash,
    policyHash: config.policyHash });
  const openSender = mode === "--recover-witness"
    ? SourceOnlyV4AwardSender.openForWitnessRecovery
    : SourceOnlyV4AwardSender.open;
  const sender = openSender({ journalPath, identity,
    payer, planner, providers,
    transport: { sendRawTransaction: (bytes, options) =>
      providers[0].sendRawTransaction(Buffer.from(bytes), options) },
    assertDeployment, network: "devnet" });
  let scanState: V4AwardScanState | null = null;
  try {
    if (mode === "--recover-witness") {
      const result = await sender.importWitnessGap();
      process.stdout.write(JSON.stringify({ event: "v4_award_witness_imported",
        ...result, broadcast: false }) + "\n");
      return;
    }
    if (mode === "--reconcile") {
      const result = await sender.reconcileHaltedReceipt(args[1]);
      process.stdout.write(JSON.stringify({ event: "v4_award_receipt_reconciled",
        ...result }) + "\n");
      return;
    }
    if (mode === "--recover") {
      const proof = await sender.recoverExpired(args[1]);
      process.stdout.write(JSON.stringify({ event: "v4_award_absence_proven",
        signature: proof.signature, digest: proof.blockDigest,
        terminalSlot: proof.terminalSlot }) + "\n");
      return;
    }
    if (mode === "--once") {
      const result = await sender.runOnce(epoch(args[1]));
      process.stdout.write(JSON.stringify({ event: "v4_award_keeper", ...result }) + "\n");
      return;
    }
    const pollMs = Number(process.env.ENGINE_V4_AWARD_POLL_MS ?? 30_000);
    if (!Number.isSafeInteger(pollMs) || pollMs < 5_000 || pollMs > 300_000) {
      throw new Error("ENGINE_V4_AWARD_POLL_MS is outside 5000..300000");
    }
    let stopping = false;
    const sleep = new AbortController();
    const stop = () => { stopping = true; sleep.abort(); };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    scanState = new V4AwardScanState(journalPath, identity);
    let cursor = scanState.load();
    let previousMaximum: bigint | null = null;
    let checkCurrentFirst = true;
    while (!stopping) {
      const maximum = await maxCurrentEpoch(providers, program, escrow,
        config.campaignIdHash, config.policyHash);
      if (maximum !== null) {
        if (cursor > maximum) { cursor = 0n; checkCurrentFirst = true; }
        const batch = await runV4AwardLoopBatch({ maximum, cursor,
          checkCurrentFirst: checkCurrentFirst ||
            previousMaximum !== null && previousMaximum !== maximum,
          runOnce: (index) => sender.runOnce(index),
          shouldStop: () => stopping });
        cursor = batch.cursor;
        scanState.save(cursor);
        previousMaximum = maximum;
        checkCurrentFirst = false;
        if (batch.result) {
          process.stdout.write(JSON.stringify({ event: "v4_award_keeper",
            ...batch.result }) + "\n");
        }
        if (batch.caughtUp) checkCurrentFirst = true;
        const waitMs = batch.result || batch.caughtUp
          ? pollMs : V4_AWARD_CATCHUP_DELAY_MS;
        if (!stopping) await delay(waitMs, undefined,
          { signal: sleep.signal }).catch((error) => {
            if (!stopping) throw error;
          });
        continue;
      }
      if (!stopping) await delay(pollMs, undefined, { signal: sleep.signal })
        .catch((error) => { if (!stopping) throw error; });
    }
  } finally {
    try { scanState?.close(); } finally { await sender.close(); }
  }
}

main().catch((error) => {
  process.stderr.write(`V4 award keeper failed: ${diagnostic(error)}\n`);
  process.exitCode = 1;
});
