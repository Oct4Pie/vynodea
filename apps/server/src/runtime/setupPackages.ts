import type { SetupPackagePreset } from "@vynodea/shared";

export const SETUP_PACKAGE_PRESETS: SetupPackagePreset[] = [
  {
    name: "essentials",
    label: "Essentials",
    description: "compiler, pkg-config, CA certificates",
    packages: ["build-essential", "pkg-config", "ca-certificates"]
  },
  {
    name: "git",
    label: "Git + SSH",
    description: "git and openssh-client",
    packages: ["git", "openssh-client"]
  },
  {
    name: "curl",
    label: "Network tools",
    description: "curl and wget",
    packages: ["curl", "wget"]
  },
  {
    name: "python",
    label: "Python",
    description: "python3, pip, venv",
    packages: ["python3", "python3-pip", "python3-venv"]
  },
  {
    name: "database",
    label: "Database clients",
    description: "Postgres and SQLite clients",
    packages: ["postgresql-client", "sqlite3"]
  },
  {
    name: "media",
    label: "Media tools",
    description: "ffmpeg",
    packages: ["ffmpeg"]
  },
  {
    name: "browser",
    label: "Browser testing",
    description: "chromium",
    packages: ["chromium"]
  }
];

export const setupPackagePresetMap = new Map(SETUP_PACKAGE_PRESETS.map((preset) => [preset.name, preset]));
