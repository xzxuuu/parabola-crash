/** Source-only, read-only retention policy for V4 sponsor recovery. Provider
 * first-available slots are only a floor estimate: they do not prove every
 * intermediate block is present. The full absence proof still compares them. */
import type { DatabaseSync } from "node:sqlite";
export type V4SponsorRetentionInput = Readonly<{
  finalizedHeads: readonly [number, number];
  firstAvailableBlocks: readonly [number, number];
  pendingFloors: readonly (number | null)[];
  pendingCloseFloors: readonly (number | null)[];
  pendingCashoutFloors?: readonly (number | null)[];
  warningMarginSlots: number;
}>;
export type V4SponsorRetentionResult = Readonly<{
  status: "healthy" | "warning" | "blocked";
  reasons: readonly string[];
  commonFinalizedHead: number;
  headSkewSlots: number;
  shallowestFirstAvailableBlock: number;
  availableLookbackSlots: number;
  pendingIntentCount: number;
  pendingCloseCount: number;
  pendingCashoutCount: number;
  oldestPendingCashoutFloor: number | null;
  legacyPendingCashoutCount: number;
  legacyPendingCloseCount: number;
  oldestPendingCloseFloor: number | null;
  legacyPendingIntentCount: number;
  oldestPendingFloor: number | null;
  minimumPendingMarginSlots: number | null;
}>;

const MAX_PROOF_FORWARD_SLOTS = 1_024;
const MAX_HEAD_SKEW = 32;
const slot = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;

export function readV4SponsorRetentionJournal(db: DatabaseSync,
  expectedGenesis: string, expectedProgramId: string): Readonly<{
    pendingFloors: readonly (number | null)[];
    pendingCloseFloors: readonly (number | null)[];
    pendingCashoutFloors: readonly (number | null)[];
  }> {
  const meta = db.prepare("SELECT settings FROM v4_sponsor_meta WHERE id=1")
    .get() as { settings: string } | undefined;
  let identity: { genesisHash?: string; programId?: string } | undefined;
  try { identity = JSON.parse(meta?.settings ?? "{}").identity; }
  catch { throw new Error("V4 sponsor retention journal settings are corrupt"); }
  if (identity?.genesisHash !== expectedGenesis ||
      identity?.programId !== expectedProgramId) {
    throw new Error("V4 sponsor retention journal identity differs");
  }
  const invalidPlacement = db.prepare(`SELECT COUNT(*) AS count FROM v4_sponsor_intents
    WHERE status IS NULL OR status NOT IN ('reserved_unsigned','signed',
      'finalized_success','finalized_failure','rent_recovered','proven_absent')`)
    .get() as { count: number };
  const invalidClose = db.prepare(`SELECT COUNT(*) AS count FROM v4_sponsor_close_intents
    WHERE status IS NULL OR status NOT IN ('reserved_unsigned','signed',
      'finalized_success','finalized_failure','proven_absent')`).get() as { count: number };
  const invalidCashout = db.prepare(`SELECT COUNT(*) AS count FROM v4_sponsor_cashout_intents
    WHERE status IS NULL OR status NOT IN ('reserved_unsigned','signed',
      'finalized_success','finalized_failure','proven_absent')`).get() as { count: number };
  if (invalidPlacement.count !== 0 || invalidClose.count !== 0 ||
      invalidCashout.count !== 0) {
    throw new Error("V4 sponsor retention journal contains an unknown intent status");
  }
  const rows = db.prepare(`SELECT finalized_floor_slot FROM v4_sponsor_intents
    WHERE status IN ('reserved_unsigned','signed')`).all() as
      Array<{ finalized_floor_slot: string | null }>;
  const parseFloor = (value: string | null): number | null => {
    if (value === null) return null;
    if (!/^(0|[1-9][0-9]*)$/.test(value)) {
      throw new Error("V4 sponsor retention pending floor is corrupt");
    }
    const floor = Number(value);
    if (!slot(floor)) throw new Error("V4 sponsor retention pending floor is out of range");
    return floor;
  };
  const pendingFloors = Object.freeze(rows.map((row) =>
    parseFloor(row.finalized_floor_slot)));
  const closeRows = db.prepare(`SELECT finalized_floor_slot FROM v4_sponsor_close_intents
    WHERE status IN ('reserved_unsigned','signed')`).all() as
      Array<{ finalized_floor_slot: string | null }>;
  const pendingCloseFloors = Object.freeze(closeRows.map((row) =>
    parseFloor(row.finalized_floor_slot)));
  const cashoutRows = db.prepare(`SELECT finalized_floor_slot FROM v4_sponsor_cashout_intents
    WHERE status IN ('reserved_unsigned','signed')`).all() as
      Array<{ finalized_floor_slot: string | null }>;
  const pendingCashoutFloors = Object.freeze(cashoutRows.map((row) =>
    parseFloor(row.finalized_floor_slot)));
  return Object.freeze({ pendingFloors, pendingCloseFloors, pendingCashoutFloors });
}

export function evaluateV4SponsorRetention(
  input: V4SponsorRetentionInput): V4SponsorRetentionResult {
  const { finalizedHeads, firstAvailableBlocks, pendingFloors, pendingCloseFloors,
    warningMarginSlots } = input;
  const pendingCashoutFloors = input.pendingCashoutFloors ?? [];
  if (finalizedHeads.length !== 2 || firstAvailableBlocks.length !== 2 ||
      !finalizedHeads.every(slot) || !firstAvailableBlocks.every(slot) ||
      !Number.isSafeInteger(warningMarginSlots) || warningMarginSlots < 1 ||
      !Array.isArray(pendingFloors) ||
      !Array.isArray(pendingCloseFloors) ||
      !Array.isArray(pendingCashoutFloors) ||
      [...pendingFloors, ...pendingCloseFloors, ...pendingCashoutFloors]
        .some((floor) => floor !== null && !slot(floor))) {
    throw new Error("V4 sponsor retention observation is invalid");
  }
  const commonFinalizedHead = Math.min(...finalizedHeads);
  const headSkewSlots = Math.abs(finalizedHeads[0] - finalizedHeads[1]);
  const shallowestFirstAvailableBlock = Math.max(...firstAvailableBlocks);
  const availableLookbackSlots = commonFinalizedHead - shallowestFirstAvailableBlock;
  const placementFloors = pendingFloors.filter((floor): floor is number => floor !== null);
  const floors = [...pendingFloors, ...pendingCloseFloors, ...pendingCashoutFloors]
    .filter((floor): floor is number => floor !== null);
  const legacyPendingIntentCount = pendingFloors.length - placementFloors.length;
  const closeFloors = pendingCloseFloors.filter((floor): floor is number => floor !== null);
  const legacyPendingCloseCount = pendingCloseFloors.length - closeFloors.length;
  const oldestPendingCloseFloor = closeFloors.length > 0
    ? closeFloors.reduce((lowest, current) => Math.min(lowest, current)) : null;
  const cashoutFloors = pendingCashoutFloors.filter((floor): floor is number =>
    floor !== null);
  const legacyPendingCashoutCount = pendingCashoutFloors.length - cashoutFloors.length;
  const oldestPendingCashoutFloor = cashoutFloors.length > 0
    ? cashoutFloors.reduce((lowest, current) => Math.min(lowest, current)) : null;
  const oldestPendingFloor = floors.length > 0
    ? floors.reduce((lowest, current) => Math.min(lowest, current)) : null;
  const minimumPendingMarginSlots = oldestPendingFloor === null ? null :
    oldestPendingFloor - shallowestFirstAvailableBlock;
  const reasons: string[] = [];
  let status: "healthy" | "warning" | "blocked" = "healthy";
  const mark = (severity: "warning" | "blocked", reason: string) => {
    reasons.push(reason);
    if (severity === "blocked" || status === "healthy") status = severity;
  };
  if (firstAvailableBlocks.some((first, index) => first > finalizedHeads[index]!)) {
    mark("blocked", "provider_retention_floor_exceeds_its_head");
  }
  if (headSkewSlots > MAX_HEAD_SKEW) mark("blocked", "finalized_heads_diverge");
  if (availableLookbackSlots < MAX_PROOF_FORWARD_SLOTS) {
    mark("blocked", "recovery_window_pruned");
  } else if (availableLookbackSlots < MAX_PROOF_FORWARD_SLOTS + warningMarginSlots) {
    mark("warning", "recovery_window_near_retention_floor");
  }
  if (legacyPendingIntentCount > 0) {
    mark("blocked", "pending_intent_has_no_presigning_floor");
  }
  if (legacyPendingCloseCount > 0) {
    mark("blocked", "pending_close_has_no_presigning_floor");
  }
  if (legacyPendingCashoutCount > 0) {
    mark("blocked", "pending_cashout_has_no_presigning_floor");
  }
  if (floors.some((floor) => floor > commonFinalizedHead)) {
    mark("blocked", "pending_floor_ahead_of_finalized_head");
  }
  if (minimumPendingMarginSlots !== null) {
    if (minimumPendingMarginSlots < 0) {
      mark("blocked", "pending_floor_pruned");
    } else if (minimumPendingMarginSlots < warningMarginSlots) {
      mark("warning", "pending_floor_near_pruning");
    }
  }
  return Object.freeze({ status, reasons: Object.freeze(reasons),
    commonFinalizedHead, headSkewSlots, shallowestFirstAvailableBlock,
    availableLookbackSlots, pendingIntentCount: pendingFloors.length,
    pendingCloseCount: pendingCloseFloors.length,
    pendingCashoutCount: pendingCashoutFloors.length,
    oldestPendingCashoutFloor, legacyPendingCashoutCount,
    legacyPendingCloseCount, oldestPendingCloseFloor,
    legacyPendingIntentCount, oldestPendingFloor,
    minimumPendingMarginSlots });
}
