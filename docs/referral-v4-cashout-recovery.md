# V4 sponsored cashout absence recovery (source only)

Every sponsored V4 cashout fee reservation saves a finalized block slot,
height, and hash before the sponsor signs. The floor comes from two
independent providers. An older journal row without that floor cannot acquire
one during migration.

If a signed cashout has no retrievable finalized receipt after its original
blockhash expires, the serial worker can scan every produced finalized block
from the saved floor through the first block above the validity height. It
compares full parsed transactions from both providers, parent hashes, block
heights, genesis, and the pinned ProgramData. An exact saved signature or any
sponsored program interaction with the target PlayBet blocks absence, including
a failed transaction that spent the sponsor's fee. A missing or pruned block,
provider disagreement, a changed journal row, or a scan that does not reach
expiry keeps the maximum fee reserved and the journal halted.

An in-process certified proof must resolve in the same exclusive worker
operation. The transition stores the checked-block transcript atomically and
marks the attempt `proven_absent` with zero fee. This frees only the unused
cashout fee budget. The placement and its PlayBet rent retain their own
finality and recovery rules. The old attempt, signature, and proof stay in the
journal. Journal startup, halt clearing, and backup restore replay the saved
transcript before accepting the release. Replay checks internal commitments; it cannot prove
the providers' historical truth after their blocks have been pruned.

Focused fixtures cover signed and unsigned attempts, possible failed
inclusion, exact signature, unrelated activity, archive gaps, wrong floor,
exclusive worker scope, encrypted restore, and transcript tampering. The V4
Devnet pilot broadcast a cashout request in round 632, and both RPCs confirmed
its successful signature. The sponsor journal recovered its receipt to
`finalized_success` after the engine stopped. Its requested 2.2903x quote
exceeded the 1.4309x crash point, so the wager settled with no payout. This
does not test a winning payout or the checked absence branch on a live
cashout. Round 635 then demonstrated a winning request: both RPCs agreed on
the finalized 1.1807x request, 1.5353x crash, and 0.011807 SOL automatic
payout from a 0.01 SOL stake. The journal recovered its successful receipt
after settlement. The checked absence branch on a live cashout remains
untested. Independent review and continuous archival operations remain
release gates.
