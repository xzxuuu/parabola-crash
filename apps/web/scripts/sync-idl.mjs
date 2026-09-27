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
const fairnessSource = resolve(here, "../../../docs/fairness.md");
const fairnessDestination = join(here, "../public/docs/fairness.md");
await mkdir(dirname(fairnessDestination), { recursive: true });
await copyFile(fairnessSource, fairnessDestination);
console.log(`Synced Anchor IDL from ${source}`);
