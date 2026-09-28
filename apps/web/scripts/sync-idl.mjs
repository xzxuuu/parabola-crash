import { copyFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const source = resolve(here, "../../../packages/idl/crash_bankroll.json");
const destination = join(here, "../public/idl/crash_bankroll.json");
await mkdir(dirname(destination), { recursive: true });
await copyFile(source, destination);
const previewSource = resolve(here, "../../../packages/idl/crash_bankroll.v2.preview.json");
const previewDestination = join(here, "../public/idl/crash_bankroll.v2.preview.json");
await copyFile(previewSource, previewDestination);
// This candidate is served for a future, explicitly pinned V4 browser route.
// Copying it does not enable V4; the browser verifies its raw SHA-256 against
// an independent release pin and the finalized deployed ProgramData.
const v4Source = resolve(here,
  "../../../review-candidates/v4-devnet-2026-09-27/crash_bankroll.devnet.json");
const v4Destination = join(here, "../public/idl/crash_bankroll.v4.candidate.json");
await copyFile(v4Source, v4Destination);
const fairnessSource = resolve(here, "../../../docs/fairness.md");
const fairnessDestination = join(here, "../public/docs/fairness.md");
await mkdir(dirname(fairnessDestination), { recursive: true });
await copyFile(fairnessSource, fairnessDestination);
console.log(`Synced Anchor IDL from ${source}`);
