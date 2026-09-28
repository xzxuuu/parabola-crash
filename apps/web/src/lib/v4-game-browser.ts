import { PublicKey, type Connection } from "@solana/web3.js";
import { engineUrl } from "./engine-origin.ts";
import { InMemoryPlaySession, type V4PreparedSponsoredPlacement }
  from "./play-session.ts";
import { loadV4DeploymentReview, verifyV4SponsorCapabilities,
  verifyV4UnboundSponsorCapabilities,
  type V4ActivationPins, type V4DeploymentReview,
  type V4GameActivation } from "./v4-game-activation.ts";
import { SourceOnlyV4PlayFlow } from "./v4-play-flow.ts";
import { SourceOnlyV4PlacementClient, createV4PlacementHttpApi,
  createV4UnboundPlacementHttpApi } from "./v4-placement-client.ts";
import { createV4CashoutTicketHttpApi } from "./v4-cashout-ticket-client.ts";
import type { V4PreparedUnboundPlacement }
  from "./v4-unbound-placement.ts";
import { SourceOnlyV4UnboundPlayFlow }
  from "./v4-unbound-play-flow.ts";

/** Build-time release pins. A missing value keeps the candidate route off.
 * The Devnet ELF digest is not a substitute for the full deployed ProgramData
 * digest: that final hash exists only after the upgrade is finalized. */
export function configuredV4GamePins(): V4ActivationPins {
  return {
    enabled: process.env.NEXT_PUBLIC_V4_GAME_ENABLED === "true",
    programId: process.env.NEXT_PUBLIC_PROGRAM_ID?.trim() || "",
    network: process.env.NEXT_PUBLIC_SOLANA_NETWORK || "devnet",
    programDataSha256: process.env.NEXT_PUBLIC_V4_PROGRAMDATA_SHA256?.trim() || "",
    idlSha256: process.env.NEXT_PUBLIC_V4_IDL_SHA256?.trim() || "",
    campaignIdHash: process.env.NEXT_PUBLIC_V4_CAMPAIGN_ID_HASH?.trim() || "",
    policyHash: process.env.NEXT_PUBLIC_V4_POLICY_HASH?.trim() || "",
    allowMainnetTransactions: process.env.NEXT_PUBLIC_ALLOW_MAINNET_TRANSACTIONS === "true",
  };
}

/** Browser entry for the source-only V4 candidate. The route switch must be
 * reviewed, configured, and deployed with the web bundle. The current V2 game
 * does not call this function. */
export async function loadConfiguredV4DeploymentReview(connection: Pick<Connection,
  "getGenesisHash" | "getMultipleAccountsInfoAndContext">,
  fetcher: typeof fetch = fetch): Promise<V4DeploymentReview> {
  const pins = configuredV4GamePins();
  if (!pins.enabled) throw new Error("V4 game route has not been released.");
  const response = await fetcher("/idl/crash_bankroll.v4.candidate.json", {
    cache: "no-store", credentials: "same-origin",
  });
  const length = Number(response.headers.get("content-length"));
  if (!response.ok || (Number.isFinite(length) && length > 2_000_000)) {
    throw new Error("V4 candidate IDL is unavailable or oversized.");
  }
  const idlBytes = new Uint8Array(await response.arrayBuffer());
  if (idlBytes.length === 0 || idlBytes.length > 2_000_000) {
    throw new Error("V4 candidate IDL is unavailable or oversized.");
  }
  return loadV4DeploymentReview({ connection, idlBytes, pins });
}

export async function loadConfiguredV4GameActivation(connection: Pick<Connection,
  "getGenesisHash" | "getMultipleAccountsInfoAndContext">,
  fetcher: typeof fetch = fetch): Promise<V4GameActivation> {
  const deployment = await loadConfiguredV4DeploymentReview(connection, fetcher);
  if (!engineUrl) throw new Error("V4 game engine origin is not configured.");
  return verifyV4SponsorCapabilities(deployment, engineUrl, fetcher);
}

export async function loadConfiguredV4UnboundActivation(connection: Pick<Connection,
  "getGenesisHash" | "getMultipleAccountsInfoAndContext">,
  fetcher: typeof fetch = fetch): Promise<V4GameActivation> {
  const deployment = await loadConfiguredV4DeploymentReview(connection, fetcher);
  if (!engineUrl) throw new Error("V4 game engine origin is not configured.");
  return verifyV4UnboundSponsorCapabilities(deployment, engineUrl, fetcher);
}

/** Placement-only assembly. Cashout ticket and owner recovery must be
 * attached before the interactive game panel can select this route. */
function assertActivatedUnbound(input: {
  activation: V4GameActivation;
  session: InMemoryPlaySession;
  prepared: V4PreparedUnboundPlacement;
}): void {
  const { activation, session, prepared } = input;
  const review = activation.review;
  if (!session.owner.equals(prepared.owner) ||
      !session.delegate.equals(prepared.delegate) ||
      !session.programId.equals(review.programId) ||
      session.genesisHash !== review.genesisHash ||
      !prepared.sponsor.equals(activation.sponsor) ||
      prepared.programDataSha256 !== review.reviewedProgramDataSha256 ||
      prepared.idlSha256 !== review.reviewedIdlSha256) {
    throw new Error("V4 unbound wager, session, and activated deployment differ.");
  }
}

export function createActivatedV4UnboundPlacementClient(input: {
  activation: V4GameActivation;
  session: InMemoryPlaySession;
  prepared: V4PreparedUnboundPlacement;
  engineOrigin: string;
  fetcher?: typeof fetch;
}): SourceOnlyV4PlacementClient {
  assertActivatedUnbound(input);
  return new SourceOnlyV4PlacementClient(input.session, input.prepared,
    createV4UnboundPlacementHttpApi(input.engineOrigin,
      input.fetcher ?? fetch));
}

/** Bind unbound placement, on-chain recovery, and cashout tickets to one
 * reviewed deployment. The live V2 panel still does not instantiate it. */
export function createActivatedV4UnboundPlayFlow(input: {
  activation: V4GameActivation;
  session: InMemoryPlaySession;
  prepared: V4PreparedUnboundPlacement;
  connection: ConstructorParameters<typeof SourceOnlyV4UnboundPlayFlow>[0]["connection"];
  engineOrigin: string;
  fetcher?: typeof fetch;
}): SourceOnlyV4UnboundPlayFlow {
  assertActivatedUnbound(input);
  const fetcher = input.fetcher ?? fetch;
  return new SourceOnlyV4UnboundPlayFlow({
    session: input.session, prepared: input.prepared,
    connection: input.connection, review: input.activation.review,
    placementApi: createV4UnboundPlacementHttpApi(input.engineOrigin,
      fetcher),
    cashoutApi: createV4CashoutTicketHttpApi(input.engineOrigin, fetcher),
  });
}

/** Bind an already reviewed, delegate-signed wager to both V4 HTTP clients.
 * It is still one-use and journal/on-chain observations remain separate. */
export function createActivatedV4PlayFlow(input: {
  activation: V4GameActivation;
  session: InMemoryPlaySession;
  prepared: V4PreparedSponsoredPlacement;
  connection: ConstructorParameters<typeof SourceOnlyV4PlayFlow>[0]["connection"];
  engineOrigin: string;
  fetcher?: typeof fetch;
}): SourceOnlyV4PlayFlow {
  const { activation, session, prepared } = input;
  const review = activation.review;
  if (!session.owner.equals(prepared.owner) ||
      !session.delegate.equals(prepared.delegate) ||
      !session.programId.equals(review.programId) ||
      session.genesisHash !== review.genesisHash ||
      !prepared.sponsor.equals(activation.sponsor) ||
      prepared.programDataSha256 !== review.reviewedProgramDataSha256 ||
      prepared.idlSha256 !== review.reviewedIdlSha256 ||
      prepared.escrow.equals(PublicKey.default)) {
    throw new Error("V4 wager, session, and activated deployment differ.");
  }
  const fetcher = input.fetcher ?? fetch;
  return new SourceOnlyV4PlayFlow({ session, prepared,
    connection: input.connection, idlBytes: review.idlBytes,
    placementApi: createV4PlacementHttpApi(input.engineOrigin, fetcher),
    cashoutApi: createV4CashoutTicketHttpApi(input.engineOrigin, fetcher),
  });
}
