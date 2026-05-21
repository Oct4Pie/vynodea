import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const sharedModuleUrl = pathToFileURL(path.resolve(scriptDir, "../packages/shared/dist/setupPresets.js")).href;
const outputPath = path.resolve(scriptDir, "../apps/web/src/sharedSetupPresets.ts");

const { RUNTIME_IMAGE_PRESETS, SETUP_PACKAGE_PRESETS, SETUP_SCRIPT_TEMPLATES } = await import(sharedModuleUrl);

const file = `export const RUNTIME_IMAGE_PRESETS = ${JSON.stringify(RUNTIME_IMAGE_PRESETS, null, 2)};
export const SETUP_PACKAGE_PRESETS = ${JSON.stringify(SETUP_PACKAGE_PRESETS, null, 2)};
export const SETUP_SCRIPT_TEMPLATES = ${JSON.stringify(SETUP_SCRIPT_TEMPLATES, null, 2)};
`;

await fs.writeFile(outputPath, file);
