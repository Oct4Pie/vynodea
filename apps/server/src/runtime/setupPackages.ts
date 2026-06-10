// SPDX-License-Identifier: Apache-2.0
import { RUNTIME_IMAGE_PRESETS, SETUP_PACKAGE_PRESETS, SETUP_SCRIPT_TEMPLATES } from "@vynodea/shared";

export { RUNTIME_IMAGE_PRESETS, SETUP_PACKAGE_PRESETS, SETUP_SCRIPT_TEMPLATES };

export const setupPackagePresetMap = new Map(SETUP_PACKAGE_PRESETS.map((preset) => [preset.name, preset]));
