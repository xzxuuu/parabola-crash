# V4 sponsor independent review request — 27 September 2026

## Status and review boundary

This is a review request, not an audit result. The original V2/source-only
status below is historical: the pinned V4 program is now deployed for an
unaudited Devnet test-SOL pilot. Standard unbound Play Balance is configured;
paid referral routing and awards remain disabled. The real Phantom cashout
reliability gate and off-host backup custody remain open. Read the
[current preparation check](v4-preparation-check-2026-09-30.md),
[read-scope and expiry follow-up](v4-read-scope-and-expiry-review-2026-09-30.md), and
[pilot evidence](v4-devnet-pilot-2026-09-28.md) for the current boundaries.
An external reviewer must inspect the exact source and binary before any paid
route is enabled. New source changes require new hashes and retesting.

The source pin table was refreshed on 30 September 2026 for the current
internal engineering handoff, including changes made after the original
packet. It identifies review inputs; it does not certify that an external
reviewer has approved them. The immutable contract candidate bundle and its
manifest retain their original hashes.

The staged Devnet-key V4 contract ELF is 1,300,104 bytes with SHA-256
`e8ad8cc923cff7f47ceb2aa852d292114c31cf93eb49e6b5d492d4521fd0ffd8`.
The staged Devnet IDL is 190,796 bytes with SHA-256
`7d37f18b1626aafc20d11d93e2c410e740aa1766335a404342a6684e9c8e8eea`.
These are **candidate** hashes from the upgrade readiness record, not a claim
that the binary implements the IDL or is approved for deployment.
The exact ELF, Devnet/localnet IDLs, and source-hash manifest are now in the
private repository's [V4 review bundle](../review-candidates/v4-devnet-2026-09-27/README.md).
CI verifies the artifact hashes, source hashes, and sole IDL root-address
substitution. The bundle deliberately excludes the Devnet program keypair.
The [archival-provider evidence review](v4-archival-provider-evidence-2026-09-27.md)
records the gap between current RPC samples and a written Devnet retention
commitment; reviewers should not infer continuous coverage from a recent
header match.

## Source pins for recovery, settlement, and local backup review

| File | SHA-256 |
| --- | --- |
| `apps/web/src/components/landing.tsx` | `9a1f164ef978c0c87f9c20533e4f20605eb850be6710a8e3cc61c5f1101a0261` |
| `apps/web/src/components/landing.module.css` | `4ab9ebb514cc14f3c0b1b7ab872c82868b80337fd3e7e20b769eaceedf0c9142` |
| `apps/web/src/lib/landing-feed.ts` | `a96bf06207e863d87882f14727e6ebecf9772369e3763b05d86d0222a2293db9` |
| `apps/web/src/lib/landing-feed.test.ts` | `7a3f1c8858ec07698c1285d8b6d92e88511493be7d261b73444e695a506a5fb8` |
| `apps/engine/src/referral-v4-sponsor-close-absence.ts` | `98632a684953cfcd0af49ea881a0189b63de6dad24c2cfcc33916df5552842e2` |
| `apps/engine/src/referral-v4-sponsor-absence.ts` | `6c4b32f313b3940ea4564fe498486162e4dc5e8551b460c0b4e1a0e3874e09ac` |
| `apps/engine/src/referral-v4-sponsor-ledger.ts` | `225f954d912c7a0e641361aef3ad38ddcaffc7c1a50ad9ed6ba6188200e5fd4d` |
| `apps/engine/src/referral-v4-sponsor-receipt.ts` | `6fc5daabaf36e0545566185739761a37f1c8d273f05a468ad2cd7442a863ea7a` |
| `apps/engine/src/v4-unbound-play-placement.ts` | `df3b2798a6dfdbe27fbe2afaa87889a941e968ddf81fc2d6b9f199fc94a57d86` |
| `apps/engine/test/v4-unbound-play-placement.test.ts` | `61f1502d323cf5ffd5d4d875cd8ba39a35cd23f3f92f89e5839849dc8c4c4f2d` |
| `apps/engine/src/v4-unbound-play-quote.ts` | `4b05a571bf1f281b179ddaad6f99ba263307952116dfced030f3779f18556daf` |
| `apps/engine/src/v4-unbound-play-admission.ts` | `36d2ecb949019947e95b5e9cb8fd5523151efe1dd0f270d6201683d1df20d990` |
| `apps/engine/src/v4-unbound-play-lifecycle.ts` | `7a585178faa2ca4fafb1fba2e3b9b21bbe49647533cb04ad0d826bd36e24725c` |
| `apps/engine/test/v4-unbound-play-quote.test.ts` | `14c258d755f1f7d71b9a5c2f741f43f5df042e2dd0f6f635b95fe0f06b103cbb` |
| `apps/engine/test/v4-unbound-play-receipt.test.ts` | `06fe64842613dde21a23b7924c3bfc4dead60a3da862628c52fee5cf74b98351` |
| `apps/engine/src/referral-v4-sponsor-worker-lock.ts` | `1d27ecaecef193fafe3b1f0e59f808024129540191ecf17641d1cc6d59c55e32` |
| `apps/engine/test/referral-v4-sponsor-worker-lock.test.ts` | `ea5964bb24a5ce62dfec7cabb78e3a658480311380614e8e7ea7a8649ae0a1bf` |
| `apps/engine/src/referral-v4-sponsor-serial-worker.ts` | `a3f126689e21e2ac097af975744063f392c9a148115d4d7d906dd7d3d2966f5d` |
| `apps/engine/src/referral-v4-sponsor-local-signer.ts` | `59035b08256bddc320cf7a408f5c363db75bf8267098f5a5c8726a14a6c00bae` |
| `apps/engine/src/referral-v4-sponsor-sender.ts` | `7efa63a483579cfb39f5be48c5ed7b721bcb6adfa87fb94b50f5ff3ac94bb56b` |
| `apps/engine/src/referral-v4-sponsor-lifecycle.ts` | `50ff4d7f58f92823e545d1be7d4144e313d46e2d9e065994e8be05da26ec2b2a` |
| `apps/engine/src/referral-v4-close-proof.ts` | `41154cdb7a827e131acd2634f4d2de8fed76e98f832d64517fde38c1ae668289` |
| `apps/engine/src/referral-v4-close-maintenance.ts` | `36c4830d26b7e45a4a8f1c9942cc5f1f7b1ad40cbfadf0fb5eeadc5a1c6b517c` |
| `apps/engine/src/run-v4-close-maintenance.ts` | `b82f76a4ba629e0545ba80cfd5f7bf4ee7870f34bf14ccc09ddccb47ce9d6878` |
| `apps/engine/src/referral-v4-sponsor-recovery.ts` | `81ada3d6934ed1b1b844428352d1ad521f9523d2d43aed70dc5294a0962c0ef7` |
| `apps/engine/test/referral-v4-sponsor-recovery.test.ts` | `4cc70c2fac4ba06a26db68971d76a0a74060aeee576d23664e658360315cd5cd` |
| `apps/engine/test/referral-v4-close-maintenance.test.ts` | `8c91efa50ea4b3afe21f86b962eabc2483c9bf85efc7935dce11bfc8f6c3965c` |
| `apps/engine/src/referral-v4-close-retry.ts` | `94a7c3fe390b06b63604b10b0e848a3f619db05c7a32a649ca5d1a3c970b4752` |
| `apps/engine/src/referral-v4-dual-rpc-quote.ts` | `f5cb38bd9ebe0ab7cb95400b15d6d118a11e77ec6c0d75ed9d839cb73a75b741` |
| `apps/engine/src/v4-unbound-placement-ingress.ts` | `e59bb21dc07e0c574d1c3c264206ccd37b9bd71a5c88340b02d7883af3dd10d6` |
| `apps/engine/src/referral-v4-placement-ingress.ts` | `e858f5dc792e13bbe5bcb64a5cbe760f1271bb0513d2e4969616d3fd1dcf6612` |
| `apps/engine/test/referral-v4-placement-ingress.test.ts` | `7683af0d490d832da3b5ef3bff6a485bf2b7296afe5fc563738bd9322c3f06c8` |
| `apps/engine/test/referral-v4-placement-http.test.ts` | `0ae378f4579bb815156d41e437e9a7bc7765248343a387ba5b3a28052b9263de` |
| `apps/engine/src/referral-v4-placement-witness.ts` | `20d51b1338798dc48fd6c9f19fe29182c11fe02a5322b95c159c2fdcf8037dfe` |
| `apps/engine/test/referral-v4-placement-witness.test.ts` | `bab96f3f1b89746977dfcceaaadce9d53910b33934439d07e3312d9ac0a9f0c5` |
| `apps/engine/src/referral-v4-deployment-gate.ts` | `75ff97dac0a451be77f9f5d2a4b5ec0911c99194b8a0ce4edd6c922c7e56b4f1` |
| `apps/engine/test/referral-v4-deployment-gate.test.ts` | `f6446647ecb7f826ae5cd7a581dc50dd0645fc54e6dd9b9ab4a65657576f3532` |
| `apps/engine/src/referral-v4-archival-header.ts` | `df85c45a16e9054b27bbfc1a13610b3617922ed0f0dca1823efcb9dfc3f4bc70` |
| `apps/engine/test/referral-v4-archival-header.test.ts` | `6d1622a70140c0cdb769862b4a34593ff466274fb51051b23fc01a543cce1f8c` |
| `apps/engine/src/referral-v4-runtime.ts` | `ca274ec42cdcb87d7e87e94814fd39ed379e4b750731e1138a38fc5e5a4def0d` |
| `apps/engine/src/solana.ts` | `a24cb4934b0ff89d6e9212db5ad926915e6c317af2516f5245af50fc2a1077bd` |
| `apps/engine/src/v4-cutover-runtime.ts` | `0fb4063613182147f46f42322fab66d354dace97726438385499648d11b42e25` |
| `apps/engine/test/referral-v4-runtime.test.ts` | `9400cd980c20647f436d1fea782a6a3f896ce76dd1c91e0128dd7464f6ab98ce` |
| `apps/engine/src/v4-engine-config.ts` | `77e47c1314831f130c68366ff745bec265fd1d2343761a5ddb0fe8b93fcc1763` |
| `apps/engine/src/main-v4-candidate.ts` | `1cf3dd6e3af93d9bc380810d0a77c6455c93c8b970899808b3c737f1e0931ac2` |
| `apps/engine/src/operator-lease-heartbeat.ts` | `18310370a5e2305e759c19abd8e0cb84e9c325fbea4618e38b18ff3c76e0b026` |
| `apps/engine/test/operator-lease-heartbeat.test.ts` | `f8ee4d96170e6e27cd865401a09c78bd2d761d909454b6cabff73ce10dd7dc10` |
| `apps/engine/test/v4-engine-config.test.ts` | `91847b75af4056537f4e0aabb6f8088df6e541d68be366759095f90884d9d634` |
| `apps/engine/src/referral-v4-sponsor-bootstrap.ts` | `44a29c351f80cc333e62c81f4f3661ccc8557a5031c77eef074f516bf395f557` |
| `apps/engine/src/initialize-v4-sponsor-journal.ts` | `ee0b1f7d5a368bced038baf7d620dc483d671e3168a2e381b27fc9cb43e8263e` |
| `apps/engine/src/referral-v4-sponsor-backup.ts` | `4d684b5cc1ec40db041d5728c90daebf455e04744dea22f70f31d2f73e21c73b` |
| `apps/engine/src/referral-v4-sponsor-encrypted-backup.ts` | `f775060e6a26f9629f76c19c6cc360ede5260b32c9ad90a8711a14f5fd477f78` |
| `apps/engine/src/referral-v4-sponsor-retention.ts` | `3aeb8fe4966ef50794d2019c5ce62d15b3f8c003a70edb6bb4d40727f42914d0` |
| `apps/engine/src/referral-v4-sponsor-cashout-absence.ts` | `32d4334c20105e295a2bc765bfc0f5cc97e0ba6213abea819fdd4f08551fccb6` |
| `apps/engine/test/referral-v4-sponsor-cashout-absence.test.ts` | `a54c05d259f473d0e38dca9615c2f1cac40ddcbd205655f56846f6fabd2c9f49` |
| `apps/engine/test/referral-v4-sponsor-absence.test.ts` | `3e6a4355361dcafa11e86c50fd9ef29f5bd0ecccffc70dca0f0fd399e5ddfab0` |
| `apps/engine/test/referral-v4-sponsor-close-absence.test.ts` | `1346375f5586c945fa823f330c5f1202a6b00f7f4627e9ff664b970a4c85fddd` |
| `apps/engine/test/referral-v4-sponsor-ledger.test.ts` | `d807d8d60b66873e92577e9b93e18bf18cd944437b98a23fd0e46f5737c7773f` |
| `apps/engine/test/referral-v4-sponsor-retention.test.ts` | `6556779cd01a9b7a448e0d64d131c9c8f074c70ae90f23e45beb830da48361f8` |
| `apps/engine/src/programdata-guard.ts` | `6d7cc48af7aba757ddba1f3f1f37849258802be90ccfc9487c149ec578e850d0` |
| `apps/engine/src/main.ts` | `74ccaa150ee4d18cf0499356bf55cebf26957fa0fd44a4a9ef8e4f03858ae22c` |
| `apps/engine/src/api.ts` | `a47ec651ab186939dab9db3e01c8d86e716b8975339a8a64bc246b3cff053de0` |
| `apps/engine/test/api.test.ts` | `1884e7954757562c79ad9c930b70e492e895438483fbbde92a3aefc3c778a202` |
| `apps/engine/src/controller.ts` | `29cc781a49f146d3b5abfdd6235d2ed87b9639816c0f18a3b36a75f088b8bf18` |
| `apps/engine/test/controller.test.ts` | `02a19af3f1aae5440ab2b053dbdba3ef0efe39e3f8e96349a44f5aa5cecd2c61` |
| `apps/engine/src/mixed-v4-settlement.ts` | `b58e47344f463498d167b667695ec6209b6913c709c04cf020375a0285b1cc7b` |
| `apps/engine/src/mixed-v4-settlement-executor.ts` | `0a9b045b8efd694c44f0485b2ba83c621feb30727d73a799b6be8b5f87681776` |
| `apps/engine/src/mixed-v4-settlement-receipt.ts` | `dc595691249cf01365ea385a4edfe9bcf0a85ce72b6811d51b8815711f2dea12` |
| `apps/engine/src/mixed-v4-settlement-absence.ts` | `c6ffb9d6001c48e6804bfd33050b2e9e86d5d8f487d0d22043b48057b196e6e1` |
| `apps/engine/test/mixed-v4-settlement.test.ts` | `03f192f091cdb75872f0630c4003ea34bce74ab1f0e723f0a5bae84f8f52b860` |
| `apps/engine/src/referral-v4-award-keeper.ts` | `68f3909467423e1053bf340c06d80965fd051bfd8b2fb8752b741349f84facec` |
| `apps/engine/src/referral-v4-award-absence.ts` | `48fb1e13f95f4962e5f3a11e4e0a9b902303e77cd3719ac2f0961878bd813793` |
| `apps/engine/src/referral-v4-award-sender.ts` | `88ad5f5605ac9c8261acee9181e90c37814dfddf07c8effbf00971cf84af8062` |
| `apps/engine/src/referral-v4-award-witness.ts` | `260bb3473e804ceeaaf25d512e18a7aa09f4b1621f000acb3b7ecac0ef92b1e6` |
| `apps/engine/src/referral-v4-award-witness-backup.ts` | `c88d6e2419f3343859fec73da2a239aad8fcee436a84d42fb8f91f177ae292fb` |
| `apps/engine/src/referral-v4-award-backup.ts` | `a87ce085c0b3ee70be987ec6171b5604b7b599119b219de0ac920c768b15a7db` |
| `apps/engine/src/referral-v4-award-encrypted-backup.ts` | `ffbbcc02bf472e150f968be106db138140d580c02bc650ddf825aadde77d496d` |
| `apps/engine/src/referral-v4-award-loop.ts` | `638568bed7164dec89b2cadbbf95da5b09ba5c8362cf5d7afb966c41346d9ace` |
| `apps/engine/src/referral-v4-award-scan-state.ts` | `883ff2b425f8c10c9f92b4f238f623e023f0ef2512797e03fee53eaaab87129c` |
| `apps/engine/src/run-v4-award-keeper.ts` | `bfaa73d1dc9624506a6a54a78eb485ce7f00a3765262ccdfb4bd3aebbd45d4f8` |
| `apps/engine/test/referral-v4-award-loop.test.ts` | `8f3326c18c78ebac50872c9b66d72e6108cbefb6e8e802437a5ce521737148e0` |
| `apps/engine/test/referral-v4-award-scan-state.test.ts` | `ba8a2e7fb217ff6e8f5ddc845e183294e4a085f5d98e1dc9a0f0d325f50070b3` |
| `apps/engine/test/referral-v4-award-keeper.test.ts` | `0ce9837c3d1980c3a50ff3a1412882be2450b9d207abbaf1fa0aa71ef5380b42` |
| `apps/engine/test/referral-v4-award-sender.test.ts` | `90a39cbf855e5c653075243a031063295d89eff28bda843514d0f469865a1a2c` |
| `apps/engine/test/referral-v4-award-backup.test.ts` | `eb96e49ef49f6e21f096ff648301743ce2068b6ec6912a57544bb3de88d72076` |
| `scripts/backup-v4-award-journal.mjs` | `e780593572eb3baa1c4c68d7255e6d53ace4df442949c4086335a9b4c2f151e6` |
| `tests/contract-referral-v4.localnet.test.mjs` | `6e06771568fe388ae13139433f16e596958882e90f92f6c2a1546197863c4d0d` |
| `apps/engine/src/referral-v4-cashout-inspector.ts` | `7305fd7bf21f55f846e955ea59f52f55995496f83ad09be71c9b2d9da3fbebf0` |
| `apps/engine/test/referral-v4-cashout-inspector.test.ts` | `37d8b433da368ed57363012b10b3b89546909bc277048953f2ea5af8942bbf7c` |
| `apps/engine/src/referral-v4-cashout-quote.ts` | `f834ed9edc3621c45cd0502329ec69884c01cbba150f170e344e68975145c85a` |
| `apps/engine/src/referral-v4-cashout-ticket.ts` | `ed6b19cef6122e41c9a986d8c84101408f0806b3fd448ceedf628ddfbfc9d89d` |
| `apps/engine/src/referral-v4-cashout-click-auth.ts` | `4a68e0d41dd00c178d3ad581c5a0cb75c0dba26011550631c624337bdc3029c8` |
| `apps/engine/src/referral-v4-cashout-ticket-pool.ts` | `efb4db809f1d835fd7b5c6debda52b97d7bca31e401abbc3594ff597fe1ac47d` |
| `apps/engine/src/referral-v4-cashout-lifecycle.ts` | `be381b5df1e3967ccafec3bd63f8369bbe3ec6c8ca0752074a7103366235f94f` |
| `apps/engine/src/referral-v4-cashout-proof.ts` | `918364cf97b0f5b47954e25a1bc8a2e092352d8084747957f27d61843a8579d2` |
| `apps/engine/src/referral-v4-cashout-retry.ts` | `28a2bd5a653a7d9e4f5407cddd31609176885b782c2e2146089f32ef15306b12` |
| `apps/engine/test/referral-v4-close-proof.test.ts` | `e064850633235af30ba4da85d4746c7ec12e179c087a417ecdd1b6f5bbdeaeec` |
| `apps/engine/test/referral-v4-cashout-quote.test.ts` | `1803564c87c71103540354b9d0d14f25dd0d8f394827f38ea9f4538196154543` |
| `apps/engine/test/referral-v4-cashout-click-auth.test.ts` | `102a2f9b0926c627caa8abb766a59efeb62237fb1ba4405d02f33a849950ea76` |
| `apps/web/src/lib/play-session.ts` | `ca1b272cedbb660ffdead0cd91abdc8787f67a10139375a1df42ca24ce57351b` |
| `apps/web/src/lib/v4-placement-session.test.ts` | `b4a64a718ae548068ea6880efee37e7f76d09a307c9dd2dffd0abc6d7bb8e294` |
| `apps/web/src/lib/v4-unbound-placement.ts` | `975ce05a7e846034cd67f46fc07397c7435ef3f1b8226baf11e29a1bcf6ab470` |
| `apps/web/src/lib/v4-unbound-placement.test.ts` | `ee2f6ed28fa354a044de6177cee69e762bbfc0dfba36f12a42d7b3bdc091c240` |
| `apps/web/src/lib/v4-unbound-cashout.ts` | `e7e75f6bfe1ef61589cdc02da31e880cd2a32c6c7c2fd79cfe86462560f539b0` |
| `apps/web/src/lib/v4-unbound-cashout.test.ts` | `75471e7aeba9322cb9e49a7aab5d4f4d8aa08c10136e429090f23479000db055` |
| `apps/web/src/lib/v4-unbound-play-flow.ts` | `dc4a9137dce4973c905afd9950510a832991c3e3a50bf179bf9b441f05442054` |
| `apps/web/src/lib/v4-unbound-owner-cashout.ts` | `e4b2450df40f0ffa6571aaab09927dbdb10d57146307523f2a3587012ffec8c8` |
| `apps/web/src/lib/v4-unbound-position.ts` | `9eb014c11d4b829e20c5d51a41c8e71ca70dfbc5069d6d285dd83a778bf20ca3` |
| `apps/web/src/lib/v4-unbound-position.test.ts` | `ad61bf6119cda7a9ffc05ea17836d702746455b58374c2f872fa0b28619b24c5` |
| `apps/web/src/lib/v4-placement-client.ts` | `c3eccfc2afb1dc118214849acfcaab7fe5a16b763ae9c04d83502821fd35abe1` |
| `apps/web/src/lib/v4-placement-client.test.ts` | `a0d9452e98cb1c93de6f87bf055307fbafb5b058745b2042d2d048c8006a265f` |
| `apps/web/src/lib/v4-play-position.ts` | `8b3c5cedc6abcec401dcb9466fb81ce7f99e9ff359babd83c2c010555b375e79` |
| `apps/web/src/lib/v4-play-position.test.ts` | `5807f7f313f06848861a5d21a22e176112fe03e18ff6bd13cb3d9532cd19daa3` |
| `apps/web/src/lib/v4-play-route.ts` | `9ca9243209891000a5703974ed0526b429dff7a557095d94eb18d01ecfb1e4aa` |
| `apps/web/src/lib/v4-play-route.test.ts` | `e0c7ed27f16c41cd364aaff72b871c3fee2e06cf04eb81aad05208896255ef51` |
| `apps/web/src/lib/v4-any-play-position.ts` | `68477cd575e8fcdab0e0f49bc5acd48d32b788052b2eecd3bf9f6c628aac7d03` |
| `apps/web/src/lib/v4-any-play-position.test.ts` | `877ede4f53a7b761ad0598a13135d3131015355405dea5943a4913c7995415a0` |
| `apps/web/src/lib/v4-bet-proof.ts` | `6e98562c38863547740899013c5e92cb42300b5a4fa54cab5bb7558074f625d6` |
| `apps/web/src/lib/v4-bet-proof.test.ts` | `d1d1097a14c22c43fbb6a90fd72fca3fab6d4defbdf79604005034dca34ec72e` |
| `apps/web/src/lib/v4-owner-cashout.ts` | `0cb049f38c2eeca5fcfade89b3fb39f2af706f9f6bff16db521c319ad74908fe` |
| `apps/web/src/lib/v4-owner-cashout.test.ts` | `b0847ac0fa598db0d0835b1165109588f73da86fa195612e7f2170be2d2c5811` |
| `apps/web/src/lib/v4-play-flow.ts` | `969fb41d48c92ad8989082a69752d165e6e40b33c2d5ed82e9e60a7cd3762d83` |
| `apps/web/src/lib/v4-play-flow.test.ts` | `5595dffb09d04262ce92d90fc96ba5c601350cfd1d8b8972d4cfc0fbc2036a8c` |
| `apps/web/src/lib/v4-game-activation.ts` | `4cb47ca519ba246bf1eecc52cf71f482a6e48ba627f73528cde31448af60055c` |
| `apps/web/src/lib/v4-game-activation.test.ts` | `5ccc6d53795bc13da632087f563e63f9a0ec0ef214735cba10d39aff10853823` |
| `apps/web/src/lib/v4-game-browser.ts` | `4f120d0d76ce3848db5ec5bbe8aca4380385dfbcb96a13a129440d2561748d06` |
| `apps/web/src/components/dashboard.tsx` | `44be848e5a03449bf495159d47591ca40970238e83f093b98eb958a86bfaec70` |
| `apps/web/src/components/v4-play-balance-panel.tsx` | `3873f60e27121cd90a2933a2fd2fe804f16c9ba1ed2520a2243cfba6e77c6f07` |
| `apps/web/src/components/fairness-verifier.tsx` | `ffa40d60206f496af159c7257c49c8a414aff2129b7eeffbce4993f5469edf0b` |
| `apps/web/src/components/play-balance-panel.module.css` | `d77622ad0099f1aad5aa217cb21e2110784cb45c37f8a8ef8f9998527b935f3c` |
| `apps/web/src/app/vaporwave.css` | `fb4d14da92b6b7d66dd3d58cb01efe12f0599c9b542a3db2a4e131a84a028483` |
| `apps/web/src/components/referrals-page.tsx` | `e8e6285eaaa0ba214142d0ea9b735dc3ad03f5292ec3c0db7503275ad2f82941` |
| `apps/web/src/lib/v4-referral-stats.ts` | `6d1ddae457e1e8f8702964fd5efbeacf079773c15598bdc8366b790af5cc4395` |
| `apps/web/src/lib/v4-referral-stats.test.ts` | `c436644f4add414ca27e812645947a64422db84c5466a9adefffdab308661390` |
| `apps/web/src/lib/v4-referral-claim.ts` | `0f1762c126537f596dba82555626a7e1711be5244bb4d5fc32de9854ebd7a9d2` |
| `apps/web/src/lib/v4-referral-claim.test.ts` | `067e51d26feed81bef15f53ee90505dc0a6b5a9a929fc70132ce6b468d132517` |
| `apps/web/src/lib/http-transaction.ts` | `b122bb97e94946283f781affd3f98541dbe76f16d8698d353466f49e23fa6a1b` |
| `apps/web/src/lib/http-transaction.test.ts` | `41ee9c93bf05eb4af9ebd99efca5c1a6cecacb047dd4688a08ff0dd5b8fa2143` |
| `apps/web/src/lib/local-rpc-proxy.ts` | `a5e288766d7dcbea1f215eff769b4d3cf3a65a4b688d6056543085687ca56baa` |
| `apps/web/src/lib/local-rpc-proxy.test.ts` | `b9d55ff31bece77fafbd08d450164b31502d12e1c7d93b8a74a5aa430f09c461` |
| `apps/web/src/lib/v4-game-browser.test.ts` | `5591f805fd6f5bae25b218206cb5c3eb6a785e8fa26872097f05cb0e6d5e5c46` |
| `apps/web/src/lib/engine-origin.ts` | `587095fe7e3304d8e62d23c79aa5fe569f9b03e80727f7b5f0e33a338978cc1a` |
| `apps/web/src/lib/engine.ts` | `84ac45dda3a4bff80685643421700a491bc0f4fbd1466995af19e040bad6d5cd` |
| `apps/web/scripts/sync-idl.mjs` | `74a38461e7c176437b18f0e3d57995aed319c2eb93840aadad2f43f24b7e7ddc` |
| `apps/web/public/idl/crash_bankroll.v4.candidate.json` | `7d37f18b1626aafc20d11d93e2c410e740aa1766335a404342a6684e9c8e8eea` |
| `apps/web/src/lib/play-session.test.ts` | `b709518f595fdcccda18912e09ead39e445c3a4896b6b4a34a1f57ec7a6e855b` |
| `apps/web/src/lib/v4-cashout-ticket-client.ts` | `21f263551b5701a849335d69a1672b731f346b584d9117d4481d45c3fee9f776` |
| `apps/web/src/lib/v4-cashout-ticket-client.test.ts` | `a4ef3fe8b8384d37824bf535c144d9181ad8fd2cbf8d7a6be8bfcf3f216565ba` |
| `apps/web/src/lib/v4-cashout-snapshot.ts` | `b1566876b16acfcf8c8f852e66b50341d15be15566c0135711bb42eefcacab35` |
| `apps/web/package.json` | `40aa6f44cc49b6eb8fad6716026b94cfa2de13f35c64c9c4b35d629eaebfdbae` |
| `package-lock.json` | `d435d76f67fe72adf66a219d4e0fc05503dc3c9fe8462e320df65c4a82e19010` |
| `scripts/backup-v4-sponsor-journal.mjs` | `4f822c37dcfc62542fcb2e6853cdf24b90faa97589473f2f877b4eacd7f91ae6` |
| `scripts/preflight-devnet-upgrade.mjs` | `948370d65614d7c4ab9351252478c882e1b2fb9e9f91f41ed8505a87d05f8e24` |
| `scripts/devnet-upgrade-snapshot.mjs` | `01dc1aeb6d914ce46062481194bff908304ce9b41fdd73f721781b3e37fe9ef0` |
| `scripts/devnet-upgrade-snapshot.test.mjs` | `e75c2e8e5bb83221f855edd1c037152520870de868f05cf578059a4adca0c1bd` |
| `scripts/snapshot-devnet-v2.mjs` | `24a99e9e3882286cba6024ee0169a385d324e5310108c065ade795ecb035581e` |
| `scripts/monitor-v4-sponsor-retention.mjs` | `4a710cc13cfe9e08b038994dea710fbf283b45388dc97e9e27f86ce06cfadedd` |
| `scripts/preflight-v4-sponsor-archive.mjs` | `72fed9bba7f9094af5b17a47f7c13f34b1011b26059be7c9c4681fab46e623bd` |
| `scripts/run-v4-sponsor-local-cycle.mjs` | `4ec298337968890f9922f294e583f0c4271b345b6134e4a00bcbd1e9cb28d2b5` |
| `scripts/run-v4-sponsor-backup-cycle.mjs` | `1d7bcc3ddb790bd0699d02042f6a88c678fd95277a5c20d1c3a9b61ba6569813` |
| `scripts/run-v4-sponsor-backup-cycle.test.mjs` | `805f439a65e8883a0ccf4cc60e01e5a581f428a45f8bbc19bc5012e7a0f52641` |
| `scripts/run-v4-award-local-cycle.mjs` | `1aa72a11604194784f7b6ad63a0835449e1afb7d3c99416fcc6c05256cbd233c` |
| `scripts/run-v4-award-local-cycle.test.mjs` | `d51c870d9670e94fb390ed98d6369799bbd657fa6ae84f92b2e9dff28cc73385` |
| `scripts/check-v4-award-backup-health.mjs` | `aae9780d9b6e33a4c24a90cc78b0ae99ce7a9a2eec166063cc0df490a099fc7d` |
| `scripts/check-v4-sponsor-backup-health.mjs` | `876fb2b545497a94bf67d676d8ea5e08d735308c07f940ff5a56edd6539be6d5` |
| `scripts/check-v4-sponsor-backup-health.test.mjs` | `ac251183bb3b572d2e87badf3d6a59f7b03b5eee7693a203dca7b4f020557bce` |
| `scripts/test-contract.sh` | `4c0db52f0886095b830c9ec5645f0b7f79c736dbf8f22ab7c921c72367f03fb2` |
| `scripts/test-v2-v4-upgrade.sh` | `827bd47b5113891130ee76bac485c8c6f79180ad627a5fc1e221c5137dfe9af1` |
| `scripts/test-v4-candidate-contracts.sh` | `20b72335b80567313c22bd8a8d2b4bc40b8d34fe40b8ca3a543c5b4da2546269` |
| `tests/contract-v2-v4-upgrade.localnet.test.mjs` | `718425f4a467b9e0a3a8be35cd1082da6e2eae7fd4877fb3b82ca4cc6ec7e598` |
| `tests/contract-referral-play-v4.localnet.test.mjs` | `128f6058f82a077091649c9ec7b65c012db0cf6cce04c32dfada92e47c4328a4` |
| `tests/contract-v4-rent-litesvm.test.mjs` | `5f2220d48afb40d720607220df0db3196f259978a99622c4ebf4eacd8ff77bd9` |
| `scripts/check-v4-review-pins.mjs` | `a4dbdb0eef71c99a0a62547055826b699da682351e09c84577490e4d75b8ac25` |
| `scripts/smoke-v4-sponsor-close-absence.mjs` | `640b765d242879b60993de5c48a64d5c7e0d61678b0a3c86c7e2f27f08224fc2` |
| `scripts/verify-v4-review-bundle.mjs` | `9477aa4a693f4f41c37bfa022886b5f0551305cdffe285c14dabba8fd92c7d88` |
| `review-candidates/v2-devnet-2026-09-28/README.md` | `691efc8c0e165961e6e0150744f68c87159928778f788ae4f937e541fbcfbab3` |
| `review-candidates/v2-devnet-2026-09-28/crash_bankroll.so` | `5d0ebc121af6b9bb7f9cc0db44189bd6e293c47d45b649d9cbd425bdfefecbbd` |
| `review-candidates/v2-devnet-2026-09-28/crash_bankroll.localnet.json` | `02b66cd693550c00424271680daa8a966739d0cc6b99613c544a0d05fd980948` |
| `review-candidates/v4-devnet-2026-09-27/README.md` | `fb3aacf096890c0c33fb2c37ca5847d54ec9cd46292ac445c0c617dd0fc49d66` |
| `review-candidates/v4-devnet-2026-09-27/manifest.json` | `906a8e78df3b7289a3450ab90e9ed7bc2f491ad9bc88284206bb970475613e8b` |
| `review-candidates/v4-devnet-2026-09-27/crash_bankroll.so` | `e8ad8cc923cff7f47ceb2aa852d292114c31cf93eb49e6b5d492d4521fd0ffd8` |
| `review-candidates/v4-devnet-2026-09-27/crash_bankroll.devnet.json` | `7d37f18b1626aafc20d11d93e2c410e740aa1766335a404342a6684e9c8e8eea` |
| `review-candidates/v4-devnet-2026-09-27/crash_bankroll.localnet.json` | `acb00cdb92820e4bcfcd0ed94593e9cfcf44b85d3d868f6c30b237ad601ab770` |
| `apps/engine/test/referral-v4-sponsor-receipt.test.ts` | `aef2df6b874d88045f8bf95e128915c8b9b0e20dd89e9e19e2d71bc5608fdf55` |
| `apps/web/src/app/docs/docs.module.css` | `3459a97717b6cd1ed74a877ce28ce261f8850d8918e71768673e0867acca884a` |
| `apps/web/src/app/providers.tsx` | `58315722423f611c411ec1d8cd6e789450f34ddc2a59b10b2cbe59a40199d90f` |
| `apps/web/src/components/bankroll-metrics-panel.tsx` | `f49f7b0f730c6fc1d323cab712a157ecb7665f418bd32ba6c6fa7dc06f61eefd` |
| `apps/web/src/components/docs-page.tsx` | `d541a1f62f2a4b01cae18e1af1315f87da9accbe2010bfe95543a87a442bb01c` |
| `apps/web/src/lib/game-leave-guard.ts` | `8b40e394a07526b07939614d57a0701118ebc24ec5638a2351a615b747716868` |
| `apps/web/src/components/page-controls.module.css` | `2de9d226322201b05d05b247f786b71fc26b2c0b04619b35356dedd373440b32` |
| `apps/web/src/components/v4-play-memory-provider.tsx` | `e0d9791d90f1376f35fafde0726023f109ae47c7cd616e1d51faba89fc950ca5` |
| `apps/web/src/lib/in-memory-play-lifecycle.ts` | `c3cf6473a2da31a57790d98cf6cc4b1b555d2bed05201a23c542441689e6f187` |
| `apps/web/src/lib/in-memory-play-lifecycle.test.ts` | `2dfb73308063df4318459a0f1d16327e1526b65b96b1139cb3423988955675b6` |
| `apps/engine/test/referral-v4-dual-rpc-quote.test.ts` | `1f6dc70340df7d8fd846f01b256fdeddfdf0d35a69fb6bd1c28f1a23e1f9e8b4` |
| `apps/web/src/lib/play-live-scope.ts` | `46c9149f349a6750259474e78b1a387e4bfcde6ff0b35a031644892e87dbad2b` |
| `apps/web/src/lib/referral-handle-claim.test.ts` | `fb4d4100d5e550f938cc8b42bf7845f6932c88047adced9cdd8bba4df28c71e8` |
| `apps/web/src/lib/referral-handle-claim.ts` | `8101bd47c51f7a96173944763a8ebf7102e856bd2d853341f39b596ee45d3c7c` |
| `apps/web/src/lib/referral-service-read.test.ts` | `61a957179228f71e9e8fefc339ede1cf6dfd8668fdfc2a9caa396e5307061a0e` |
| `apps/web/src/lib/referral-service-read.ts` | `c009518f7c6f3e4dda983b449c55757283097f1be37e3f54043a10980ca4d13d` |
| `scripts/probe-v4-cashout-rpc.mjs` | `a48218bb481430d523a4440fe1ff61627e2cfee8c88d1765a15bb38f16128623` |
| `apps/web/src/components/site-chrome.tsx` | `525853ecbd007b65bf4e952dd954cf19fafae70c1731e44510c9ed3815b5e18b` |
| `apps/web/src/lib/bankroll-metrics.test.ts` | `3796c1ebba02067e8477dd39e4c43b56f30027370e3299dd78d65a7d3bd75d01` |
| `apps/web/src/lib/bankroll-metrics.ts` | `9872b50cc7b134570660c1d5b97ad4eab63cfb01eb442a71e13807665a694df6` |
| `apps/web/src/lib/crash-program-read-scope.test.ts` | `489b395fe2f3cfd8b3ac0f98307a292d8393bfb8a4a72eb8e43c79ad2924e557` |
| `apps/web/src/lib/crash-program-read-scope.ts` | `feaef57be67001cdd40664eb4533e177af501c62fd935fdd21fd69df8bab9c99` |
| `apps/web/src/lib/referral-handle-read.test.ts` | `ede640ff8e43ce1163ac7adaa999e02b27b90860b294125708dc7c4562059768` |
| `apps/web/src/lib/referral-handle-read.ts` | `671ab3bfb8975105f5afd3165790cfb322b4391c686f3efa4b810ab68c98222f` |
| `apps/web/src/lib/use-crash-program.ts` | `e3f29bce8dcf562d31d65715ab5dea2e54ed21dde86a37660a9c7f62eef425b5` |
| `apps/web/src/lib/verifier-ui.test.ts` | `31000166a6ba34f27f2ff212df56c774c85eed3a44f55f4f31cff8c8fb97d045` |
| `apps/web/src/lib/verifier-ui.ts` | `d2ed86796e0ed7632f914b29c98fd50b0e869a53fb34cc213ff3af230f0a06c2` |


## Questions for the independent reviewer

1. Can any close be signed or broadcast before its exact message, fee cap,
   sponsor wallet liability, and dual-finalized floor are durable? Can a
   restart or competing process produce a second different close while the
   first remains uncertain?
   Does the dedicated worker hold the process lock throughout review, signing,
   persistence, broadcast, and absence recovery? Can any direct journal or
   sender route bypass it, or can lock release race a broadcast? Check the
   new bounded close-maintenance pass: it retries saved signed bytes first,
   skips in-flight unsigned reservations, pages past unready bets, and must
   never run in the live cashout request path. Review the offline recovery
   mode's exact-byte retries, archival fallback, and halt clearing after all
   pending families have finalized or been proved absent.
   Check that the candidate engine and maintenance command reject a missing
   journal before opening routes or signing; first-time provisioning must
   bind a new sponsor wallet to one reviewed journal and backup.
   Inspect the bootstrap's staged publication, fresh-wallet RPC checks,
   marker durability, and crash points between marker and journal creation.
2. Does the checked archive interval cover every possible inclusion of a
   signed or unsigned close, including a dropped processed quote fork, failed
   transactions, skipped slots, CPI, loaded addresses, and blockhash expiry?
   Is target-PlayBet classification sufficiently conservative?
   Can an exact placement or close retry race with either absence scan, and
   what exclusive-worker boundary must surround review and broadcast?
3. Can provider disagreement, incomplete parsed block data, a pruned floor,
   a changed ProgramData pin, or a corrupted journal/transcript ever free a
   fee reservation or permit a new attempt? Does an absence release leave
   PlayBet rent outstanding?
4. Are the SQLite migration and `proven_absent` invariants sound for both
   pre-existing NULL-floor close rows and signed/unsigned new rows? Are backup
   replay and halt-clear validation mandatory on every recovery path?
   Review recovery after an interrupted absence scan: only an exact proof halt
   may resume, the matching pending family has priority, an already committed
   proof must replay before halt clearance, and other liabilities retain the
   general restart halt. Receipt review may proceed with weak retention, but
   absence still requires complete archival block coverage.
5. Is the encrypted archive format, random key custody, atomic publication,
   authentication, restore validation, and failure cleanup suitable for the
   operating environment? What key rotation, off-host copy, and restore drill
   procedure is required? Check that the combined local cycle cannot claim
   health from a wrong journal pin, stale live code, failed archive, or failed
   restore, and that it reports a nonzero exit while preserving any archive
   already published.
6. Independently verify the contract ELF against the reviewed Rust source and
   IDL, rent recipient and retention-slot rules, settlement dependencies,
   account layout, and cross-generation migration. Review V4 sponsor signer
   custody and live routing when those components exist. Check that the
   V2 runtime fails closed on a staged V4 deployment until the served IDL,
   mixed settlement gateway, Play relay, and close worker are rolled out
   together.
7. For the source-only mixed settlement sender, verify that every signed batch
   came from the complete four-generation scan; that a timeout, restart,
   changed ProgramData, stale status, wrong signature, or expired blockhash
   cannot authorize a second different transaction while inclusion remains
   unknown; that both independent finalized receipts bind the saved signature,
   message, slot, fee, and outcome; and that the journal's process and lease
   boundaries are adequate.
   Review the saved pre-signing floor, complete paired block scan, exact
   signature classification, atomic `proven_absent` transition, and startup
   transcript replay before any live operator integration. Also review the
   new finalized-failure halt and explicit digest-bound acknowledgment: a
   failed transaction must not cause an automatic fee-spending retry, and
   clearing the halt must require the same paired finalized receipt, current
   ProgramData, and operator lease.
   Review the optional controller boundary: all four filtered account scans
   must succeed before a round opens; a confirmed zero outstanding count must
   not mark settlement complete while a signed journal attempt is unresolved;
   and a finalized failed attempt must block the next round.
   The sender now implements this preflight directly. Confirm it rejects a
   pending journal signature and rechecks lease and journal state after all
   four account scans, including after process restart.
   Confirm the expanded candidate IDL gate pins the complete Vault,
   ExitGuard, and Round layouts used by the controller, plus the exact
   open/capture/reveal/cancel instruction metas and arguments. ABI matches do
   not replace a review of the V4 ELF's behavior.
   For the separate referral award keeper, review the dedicated payer, exact
   action ABI, durable pre-signing floor, one-signature journal, late receipt
   reconciliation, complete two-provider block scan, included-signature
   classification, atomic `proven_absent` transition, and startup transcript
   replay. Check the migration from earlier source-only award journals and
   whether a missing or pruned archive always leaves the payer halted.
   Review the local award backup and restore drill: it must preserve WAL
   commits, validate each signed row and absence transcript, authenticate
   ciphertext, and never overwrite an earlier archive. A restored older
   snapshot can omit later signatures; independent off-host continuity and a
   deployed V4 drill remain open. Review the separate award signature witness:
   its fsynced replacement must precede SQLite signed-attempt persistence,
   and its full-chain comparison must halt on a missing file, stale restored
   journal, witness-ahead crash gap, or changed historical signature. Check
   that witness-gap import enforces the signed instruction's canonical
   publish/finalize/claim/release metadata and never broadcasts its bytes;
   only a dual finalized receipt or checked archival absence may clear its
   halt. Check the operational plan for independently preserving the latest witness;
   copying an old journal and old witness together is not safe recovery.
   Check that the read-only retention monitor includes every pending award
   floor, including a valid witness-only crash gap, and reports a missing
   witness or halted award journal as unhealthy.
   Review the local award cycle's exclusive lock, separate encrypted witness
   checkpoint, authenticated joint restore, no-overwrite publication, and
   behavior when only one artifact was published before a failure. Its local
   checkpoint does not replace independent off-host continuity.
   Review the award health check's newest-pair selection, authenticated
   restore, and comparison to the current signed-attempt witness. It is an
   operator check, not an independent continuity authority.
   Review current-epoch priority and historical catch-up in the award loop;
   the cursor is a durable scheduling hint in the award journal, not a payment
   authority. RPC rate limits can still interrupt a long sweep.
8. Check that the V4 Play cashout inspector accepts only the reviewed
   candidate instruction and canonical PlayBet/round/session PDAs, then
   review the separate dual-RPC chain quote, certified ticket, same-wallet
   sponsor budget journal, local signer, and finalized receipt rule.
   The signer must never return unjournaled bytes. Check the source-only
   one-use first broadcast after a processed-bank ProgramData check,
   receipt-first exact-byte retry, exclusive worker, and checked cashout
   absence recovery before live routing.
   In particular, assess quote latency near a cashout cutoff and whether the
   finalized floor can be reused safely without delaying the user's click.
   The [latency plan](v4-cashout-fast-path.md) records an 8.2-second
   sequential read-only sample against current V2 Devnet RPCs; verify that
   background preparation and a fresh click-time check preserve the on-chain
   inclusion-slot rule without exhausting sponsor fee budgets.
   The worker now rechecks the claimed window after the account batch using
   the later context slot and an upper bound on block-height growth; review
   whether that bound and the two-second code certificate are adequate near
   the flight cutoff.
   Review the new ticket pool and delegate click signature: can a different
   browser trigger a pre-signed cashout, can an older refreshed challenge be
   replayed, or can an HTTP adapter choose a different placement or digest?
9. For the source-only V4 placement HTTP route, confirm that it cannot accept
   browser-selected sponsor, referrer, campaign, policy, or epoch; that its
   identity matches the cashout gateway and deployed code; and that malformed
   delegate-signed bytes are rejected before sponsor work. Check that an
   ambiguous send remains journaled, that the read-only placement status does
   not represent a chain receipt, and that the optional gateway is absent
   from the live V2 entry point. Check that the browser session signer refuses
   altered account metas, stake, cap, route, IDL, and betting cutoff, and that
   the browser's one-shot client does not retry after an ambiguous response.
   Review the single-RPC server witness resolver as a candidate finder only:
   no binding, epoch, round, or campaign value from it may bypass the worker's
   separate two-provider account and ProgramData checks.

## Local evidence and remaining gates

The engine suite passed 332/332 after the source-only V4 placement HTTP
boundary and checked cashout absence recovery, the
mixed-settlement finalized-failure halt and acknowledgment test, and startup
replay of all three absence transcripts, including the three optional V4
controller boundary tests. Startup rejects missing or
orphaned transcript tables before sponsorship can resume. The
cashout absence file passed 5/5, the cashout quote file passed 5/5, the
close/cashout receipt file passed 17/17, and engine typecheck passed on this source
revision. Close-absence tests cover expiry, failed possible inclusion, exact
signature, unrelated sponsor activity, missing/pruned blocks, wrong or absent floor,
replay, and backup tampering. Local encrypted backup tests cover restore,
wrong key, ciphertext tampering, file modes, and non-overwrite. An encrypted
restore drill also replayed a real close absence transcript. These are
self-produced tests, not independent security assurance. A read-only RPC
retention sample succeeded; it is not continuous archival proof or a service
retention commitment. A separate synthetic close parser smoke and a disposable
journal local-cycle smoke passed against the two current Devnet RPCs. Both
sampled live V2 ProgramData; neither tests a deployed V4 close worker.
Focused close retry tests now cover saved-byte review, code and blockhash
drift, ambiguous transport, and signature mismatch. The journal rejects a
broadly accessible WAL directory and symlinked database path.
The source-only serial worker coordinates placement, close, retries, and both
absence scans under one held lock. A focused test confirms signed placement
bytes are durable before transport and an exact retry waits for an in-flight
send. Another test removes the lock file during retry review and confirms no
broadcast, a held reservation, and a halted journal. Persistent-journal signer,
sender, and absence helpers now require the lock's active serialized async
context; direct calls without it fail before broadcast or proof. In-memory
fixtures retain direct helper access for testing. A persistent-journal
placement or close absence proof must resolve in the same worker operation
that performed its scan. No live gateway imports this worker, so integration
and independent bypass review remain release gates.
The startup guard now requires the exact current V2 ProgramData for the
served V2 settlement IDL or the exact reviewed V3 ELF for its checked-payout
IDL. It identifies the staged V4 ELF but refuses to start the V2 runtime on
it. A child-process test verifies rejection before the engine listens and
immediate release of the operator lease. The configured private RPC still
reported the canonical Devnet genesis and current V2 ProgramData pin in a
read-only sample; this does not verify a future V4 deployment.
The source-only mixed settlement sender durably records one signed batch
before broadcast and reuses its exact bytes after an ambiguous send and
SQLite restart. Its focused test covered all four bet generations, finalized
reconciliation, expired-unknown halt, and wrong-signature halt. It is not
instantiated by the live V2 entry point. Checked archival resolution of an expired
unknown settlement exists in source and fixture tests, but has not been
drilled against a deployed V4 program. The controller accepts an optional mixed
settlement runtime and calls it before completing a closed round, even when a
confirmed Round reads zero outstanding bets. This is a source-only seam: the
live V2 entry point passes no V4 runtime and still rejects V4 ProgramData.
Focused controller tests cover unopened-round scan failure, pending-signature
reconciliation, and a finalized failure that blocks the next round.
The candidate gate now also checks the controller's core round instructions
and complete account layouts for Vault, ExitGuard, and Round. A read-only
check of the staged Devnet-key IDL with SHA-256
`7d37f18b1626aafc20d11d93e2c410e740aa1766335a404342a6684e9c8e8eea`
passed this gate; focused tests reject changed open-round signer flags and a
shifted Vault reserve field. This does not prove the staged ELF implements the
IDL or authorize its deployment.
The localnet V4 Play contract test now creates real accounts across all four
bet generations, runs the mixed planner, and broadcasts its four-instruction
batch through the durable sender. The test reopens the journal and reconciles
the same finalized signature before checking that no bets remain. Its two
receipt URLs reach one local validator, so this checks the end-to-end account
and journal path without proving independent Devnet receipts or an archive
recovery drill.
The retry also rechecks the operator lease after the asynchronous ProgramData
read; a focused race test loses the lease during that read and confirms no
broadcast until the lease is held again.
Journal replay checks the saved round and settle/refund label against the
signed instruction discriminators and round PDA. A tampered round label
halts on reopen.
The source-only V4 Play cashout inspector checks exact account order,
delegate and sponsor signature positions, an empty sponsor signature, the
candidate IDL ABI, and bounded compute fees. Its focused tests reject
altered IDL, wrong PDAs or metas, extra instructions, and a signed sponsor
slot. No V4 cashout route imports it yet.
The source-only cashout quote checks both providers' code and account bytes,
exact fee, blockhash, session, sponsor balance, and cutoff, then obtains a
paired finalized floor and rechecks the cutoff. Its in-process certification
rejects object copies and modified message bytes. It is not a sponsor fee
journal or signer, and its latency has not been measured against live V4 RPCs.
Its source-only ticket is single use and rejects a click after the checked
curve, session, round, or blockhash window; the caller must supply a trusted
current slot and height. The claim and deployment pins now gate a reservation
in the same SQLite sponsor journal as placement and close. The local Devnet
signer persists the exact two-signature cashout before returning bytes. A
two-provider finalized receipt checker charges only the actual fee and keeps
ambiguous or pruned history reserved. Focused tests cover shared campaign
cap, restart halt, delegate signature preservation, finalized success, and
divergent/pruned receipts. The source-only serial worker now prepares tickets
outside the sponsor signing queue and owns one click operation through trusted
tips, paired processed-bank sponsor and full ProgramData checks, reservation,
durable signer, and a
one-use first broadcast. Retry or restart requires the complete two-provider
finalized receipt and deployment review before rebroadcast. Scheduled ticket
refresh and the live gateway remain unimplemented. Checked cashout absence is
source only and still needs independent review and operational archive
coverage. The worker rechecks the claimed ticket at the later account context
slot before reserving the fee; the click path has not met a measured V4 latency
target. Two read-only V2 samples of the new tip and account-batch shape took
1.65 and 1.91 seconds with 700,149-byte ProgramData.
The source-only ticket pool binds a quoted transaction to a finalized journal
placement and issues a one-use, position-scoped challenge. The browser's
in-memory session delegate signs that message locally at click time. The
engine verifies the signature before removing the cached ticket and entering
the sponsor worker. The optional HTTP adapter enforces browser origin, request
size, strict fields, and rate limits, and returns journal attempt status after
an uncertain click. It is not injected by the live V2 startup. Review its
status and error semantics, rate policy, refresh scheduling, and shutdown
behavior before a live V4 route is enabled.
A local certified quote fixture now exercises ticket claim, persistent fee
reservation under the worker lock, owner-only sponsor key, and durable
two-signature bytes in one operation. The backup snapshot count now includes
pending cashouts, and the retention monitor includes their pre-signing floors;
focused tests cover both accounting paths.
The ticket's lifetime now starts at quote certification; a focused clock test
shows that delaying ticket construction cannot renew an old quote.
The click path now obtains a fresh, two-provider sponsor balance certificate
under the serial worker lock and uses the lower of that balance and the quote
balance. This closes the stale-wallet-reserve gap after another sponsored spend.
The new cashout absence proof scans from the original finalized floor through
blockhash expiry, stores a durable checked-block transcript, and releases
only an unused fee. Focused synthetic tests include signed and unsigned
attempts, failed possible inclusion, provider gaps, copied proof, worker
scope, encrypted restore, and tampering. A real Devnet archival recovery
drill and independent review remain open.

Before paid routing: obtain an independent review report tied to these exact
hashes and a final candidate ELF/IDL; operate two genuinely independent
archival sources with monitored complete finalized history; keep encrypted
journal backups and keys separately off-host; drill restore and reconciliation;
review and integrate the serial worker as the exclusive signer, sender, and
absence boundary, complete the live ABI rollout, then run a V4 Devnet smoke
against the deployed ProgramData pin.
