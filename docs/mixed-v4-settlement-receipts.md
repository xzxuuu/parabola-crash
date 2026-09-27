# Mixed V4 settlement receipt gate (source only)

The mixed settlement sender persists the operator's exact signed transaction
before broadcast. An unknown submission remains pending through restart. It
may mark that attempt finalized only after two independent RPCs on the same
genesis return the same finalized signature, legacy transaction message, slot,
network fee, and success or failure result. The saved signature and message
must match the receipt. A missing or pruned receipt, provider disagreement,
or an unfinalized failure keeps the journal from signing a replacement batch.
The sender stores the finalized receipt digest, slot, and charged fee with
the terminal attempt. A finalized **failed** transaction also halts new
signing, preventing a polling loop from repeatedly paying for the same
deterministic failure. Resuming requires an explicit acknowledgment naming
that exact digest; the sender rechecks the same failed transaction on both
providers and rechecks the deployment and operator lease before clearing the
halt. A missing or changed receipt cannot be acknowledged. The operator must
inspect and resolve the underlying failure before making that call.

The sender requires two receipt providers at construction. Devnet requires
separate HTTPS hosts and the canonical genesis. Localnet accepts distinct
loopback origins for tests. Every new signed attempt now saves a paired
finalized block checkpoint before signing. An older journal row keeps a NULL
checkpoint after migration and cannot use absence recovery.

For an expired ambiguous attempt, the source-only
[absence recovery](../apps/engine/src/mixed-v4-settlement-absence.ts) scans
every produced finalized block from the saved checkpoint through the first
block above the original blockhash validity height. Both providers must
return identical complete parsed blocks and a continuous parent chain. An
exact saved signature, a missing or pruned block, a changed Devnet deployment pin,
or provider disagreement keeps the journal halted. A successful scan stores
the checked block transcript and marks the old attempt `proven_absent` in one
SQLite transaction. Startup replays that transcript before admitting work.
The replay checks internal commitments; it cannot prove the providers'
historical truth after their blocks are pruned.

The controller has an optional V4 settlement runtime boundary that checks all
four account scans before round opening and waits for this journal before
marking a closed round settled. The live V2 entry point does not instantiate
that boundary. The sender implements the preflight and checks its own journal
and operator lease before and after the four scans. An unresolved signed
attempt prevents a successor round from opening. Its mixed
four-generation batch and journal restart path passed against a local validator
running the V4 candidate, with two URLs to that one validator. Independent
review, live operator lease integration, archival retention, and a Devnet V4
fault drill remain release gates.
