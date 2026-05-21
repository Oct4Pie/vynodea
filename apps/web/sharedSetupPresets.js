export const RUNTIME_IMAGE_PRESETS = [
    {
        "name": "vynodea",
        "label": "Vynodea default",
        "description": "Default Vynodea development image",
        "image": "vynodea/dev:latest"
    },
    {
        "name": "node22",
        "label": "Node 22",
        "description": "Node.js 22 on Debian Bookworm",
        "image": "node:22-bookworm"
    },
    {
        "name": "python312",
        "label": "Python 3.12",
        "description": "Python 3.12 on Debian Bookworm",
        "image": "python:3.12-bookworm"
    },
    {
        "name": "go123",
        "label": "Go 1.23",
        "description": "Go 1.23 on Debian Bookworm",
        "image": "golang:1.23-bookworm"
    },
    {
        "name": "rust",
        "label": "Rust",
        "description": "Rust toolchain on Debian Bookworm",
        "image": "rust:1-bookworm"
    }
];
export const SETUP_PACKAGE_PRESETS = [
    {
        "name": "essentials",
        "label": "Essentials",
        "description": "compiler, pkg-config, CA certificates",
        "packages": [
            "build-essential",
            "pkg-config",
            "ca-certificates"
        ]
    },
    {
        "name": "git",
        "label": "Git + SSH",
        "description": "git and openssh-client",
        "packages": [
            "git",
            "openssh-client"
        ]
    },
    {
        "name": "curl",
        "label": "Network tools",
        "description": "curl and wget",
        "packages": [
            "curl",
            "wget"
        ]
    },
    {
        "name": "python",
        "label": "Python",
        "description": "python3, pip, venv",
        "packages": [
            "python3",
            "python3-pip",
            "python3-venv"
        ]
    },
    {
        "name": "database",
        "label": "Database clients",
        "description": "Postgres and SQLite clients",
        "packages": [
            "postgresql-client",
            "sqlite3"
        ]
    },
    {
        "name": "media",
        "label": "Media tools",
        "description": "ffmpeg",
        "packages": [
            "ffmpeg"
        ]
    },
    {
        "name": "browser",
        "label": "Browser testing",
        "description": "chromium",
        "packages": [
            "chromium"
        ]
    }
];
export const SETUP_SCRIPT_TEMPLATES = [
    {
        "name": "node-pnpm",
        "label": "Node / pnpm",
        "description": "Install JavaScript dependencies with the pinned package manager",
        "script": "corepack pnpm install"
    },
    {
        "name": "node-npm",
        "label": "Node / npm",
        "description": "Install npm dependencies",
        "script": "npm install"
    },
    {
        "name": "python-uv",
        "label": "Python / uv",
        "description": "Install Python dependencies with uv",
        "script": "uv sync"
    },
    {
        "name": "python-pip",
        "label": "Python / pip",
        "description": "Install Python dependencies from requirements.txt",
        "script": "python3 -m pip install -r requirements.txt"
    },
    {
        "name": "playwright",
        "label": "Playwright",
        "description": "Install dependencies and browser binaries needed by Playwright",
        "script": "corepack pnpm install\ncorepack pnpm exec playwright install --with-deps"
    },
    {
        "name": "rust",
        "label": "Rust / Cargo",
        "description": "Fetch Cargo dependencies",
        "script": "cargo fetch"
    },
    {
        "name": "go",
        "label": "Go modules",
        "description": "Download Go module dependencies",
        "script": "go mod download"
    }
];
//# sourceMappingURL=sharedSetupPresets.js.map