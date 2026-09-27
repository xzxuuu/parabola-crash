# V4 sponsored close absence recovery (source only)

The V4 sponsor close path now saves a finalized block floor before the close
message can be signed. The floor is the same produced block, height, and hash
observed by two independent finalized RPCs. An older close row without this
floor remains unresolved; migration never invents a later checkpoint.

After a close's original blockhash expires, the source-only recovery path can
scan every produced finalized block from the saved floor through the first
block above the saved validity height. It reads full parsed transactions from
both providers, compares their normalized contents, checks parent hashes and
heights, checks the pinned ProgramData, and rejects the exact saved signature
or any sponsored V4 interaction with the target PlayBet. A missing status
lookup, missing block, pruned floor, provider disagreement, changed journal
row, or incomplete bounded scan keeps the reservation held.

A successful scan produces an in-process certified proof. Its terminal
transition atomically stores a normalized checked-block transcript and marks
the close attempt `proven_absent`. The unspent **close fee** becomes available
for a later attempt. The original placement stays `finalized_success`; its
PlayBet rent remains outstanding until an independently verified successful
close returns it. The close key and original signed bytes remain in history.
Halt clearing and SQLite backup validation replay every stored placement and
close absence transcript. Replay checks internal commitments; it cannot
cryptographically establish that the two RPCs supplied truthful history once
the blocks have been pruned.

The focused tests cover signed and unsigned close recovery, a failed possible
inclusion, an exact saved signature, unrelated sponsored activity, a pruned
floor, a provider gap, wrong anchor, copied proof, restart replay, and backup
tampering. This path is not wired to a live signer, sender, scheduler, or V2
engine. No Devnet V4 close transaction has been sent. An external security
review and archival operations are required before paid routing.
