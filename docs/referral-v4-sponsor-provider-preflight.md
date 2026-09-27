# V4 sponsor archival RPC preflight

**Source-only, read-only.** `scripts/preflight-v4-sponsor-archive.mjs` checks
whether two configured Devnet RPC endpoints can supply the same recent and
historical finalized block evidence. It does not load a signing key, submit a
transaction, clear a sponsor halt, or enable paid referrals.

Save separate owner-only files:

```text
target/devnet/private-rpc-url.txt
target/devnet/private-audit-rpc-url.txt
```

Each file contains one HTTPS Devnet RPC URL. They must have distinct hostnames
and, for release use, independent provider ownership and archival backends.
Keep the URL (including its API key) out of git, logs, screenshots, and this
document. Restrict both files with `chmod 600`. Run the provider check with:

```sh
node scripts/preflight-v4-sponsor-archive.mjs --provider-only
```

The script checks canonical Devnet genesis, the current program's upgradeable
loader link and exact full ProgramData byte agreement, finalized head skew,
each provider's retention boundary, matching produced slots near the head and
1,024 slots back, and matching full parsed transactions in one block in each
window. The output shows only host-independent evidence and hashes; it never
prints either URL. Any unavailable, incomplete, pruned, or disagreeing response
fails closed. The checked block call requests transaction version 1 because
current Devnet blocks contain version 1 transactions; both configured
providers must return their full contents. This is a capability sample, not
continuous archival coverage.

After a reviewed V4 candidate is actually deployed, set its exact reviewed
full ProgramData SHA-256 and rerun:

```sh
V4_SPONSOR_EXPECTED_PROGRAMDATA_SHA256=<reviewed-deployed-hash> \
  node scripts/preflight-v4-sponsor-archive.mjs --release
```

Release mode additionally pins that deployed hash. It cannot pass while the
live program is still V2. Neither mode proves that the two provider companies
are independent, that their histories will remain available, or that they did
not agree on a false response. Monitor block retention and disagreement
continuously, back up the sponsor journal and transcript together, and rehearse
recovery before enabling paid sponsorship. A private endpoint's successful
sample is not a substitute for independent contract and security review.
