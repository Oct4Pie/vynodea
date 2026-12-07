import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const FRONTEND = path.join(ROOT, "apps/control-plane/src/frontend");

async function readSource(relativePath) {
  return fs.readFile(path.join(ROOT, relativePath), "utf8");
}

test("Tailwind CSS v4 is configured in Vite", async () => {
  const viteConfig = await readSource("apps/control-plane/vite.config.ts");
  assert.ok(viteConfig.includes("@tailwindcss/vite"), "Vite config should import @tailwindcss/vite plugin");
});

test("Tailwind CSS entry point exists with @import tailwindcss", async () => {
  const indexCss = await readSource("apps/control-plane/src/frontend/index.css");
  assert.ok(indexCss.includes('@import "tailwindcss"'), "index.css should import tailwindcss");
  assert.ok(indexCss.includes("@theme inline"), "index.css should define @theme inline for Shadcn/ui");
});

test("Shadcn/ui Button component exists", async () => {
  const button = await readSource("apps/control-plane/src/frontend/components/ui/button.tsx");
  assert.ok(button.includes("buttonVariants"), "Button should define buttonVariants");
  assert.ok(button.includes("VariantProps"), "Button should use VariantProps from CVA");
});

test("Shadcn/ui Card component exists", async () => {
  const card = await readSource("apps/control-plane/src/frontend/components/ui/card.tsx");
  assert.ok(card.includes("CardHeader"), "Card should export CardHeader");
  assert.ok(card.includes("CardContent"), "Card should export CardContent");
});

test("Landing page uses Shadcn/ui Button component", async () => {
  const landing = await readSource("apps/control-plane/src/frontend/components/LandingPage.tsx");
  assert.ok(landing.includes('from "@/components/ui/button"'), "LandingPage should import Button from Shadcn/ui");
  assert.ok(landing.includes('from "@/components/ui/card"'), "LandingPage should import Card from Shadcn/ui");
  assert.ok(landing.includes("Safe workspace runtime"), "Landing page should have hero headline");
});

test("Dashboard layout uses Shadcn/ui sidebar components", async () => {
  const layout = await readSource("apps/control-plane/src/frontend/components/DashboardLayout.tsx");
  assert.ok(layout.includes('from "@/components/ui/sheet"'), "Layout should import Sheet for mobile sidebar");
  assert.ok(layout.includes('from "@/components/ui/dropdown-menu"'), "Layout should import DropdownMenu for user menu");
  assert.ok(layout.includes('from "@/components/ui/avatar"'), "Layout should import Avatar");
});

test("App.tsx imports LandingPage and DashboardLayout", async () => {
  const app = await readSource("apps/control-plane/src/frontend/App.tsx");
  assert.ok(app.includes('from "./components/LandingPage"'), "App should import LandingPage");
  assert.ok(app.includes('from "./components/DashboardLayout"'), "App should import DashboardLayout");
  assert.ok(!app.includes('from "./styles.css"'), "App should not import old styles.css directly");
});

test("HomePage uses Tailwind utility classes", async () => {
  const home = await readSource("apps/control-plane/src/frontend/components/HomePage.tsx");
  assert.ok(home.includes('className="space-y-'), "HomePage should use Tailwind spacing classes");
  assert.ok(home.includes('from "@/components/ui/card"'), "HomePage should import Shadcn/ui Card");
});

test("RuntimeList uses Tailwind utility classes", async () => {
  const list = await readSource("apps/control-plane/src/frontend/components/RuntimeList.tsx");
  assert.ok(list.includes('from "@/components/ui/card"'), "RuntimeList should import Shadcn/ui Card");
  assert.ok(list.includes('from "@/components/ui/badge"'), "RuntimeList should import Shadcn/ui Badge");
});

test("RuntimeDetail uses Tailwind utility classes", async () => {
  const detail = await readSource("apps/control-plane/src/frontend/components/RuntimeDetail.tsx");
  assert.ok(detail.includes('from "@/components/ui/card"'), "RuntimeDetail should import Shadcn/ui Card");
  assert.ok(detail.includes('from "@/components/ui/badge"'), "RuntimeDetail should import Shadcn/ui Badge");
});

test("utils.ts exports cn() helper for Tailwind class merging", async () => {
  const utils = await readSource("apps/control-plane/src/frontend/lib/utils.ts");
  assert.ok(utils.includes("export function cn"), "utils.ts should export cn function");
  assert.ok(utils.includes("clsx"), "cn should use clsx");
  assert.ok(utils.includes("twMerge"), "cn should use tailwind-merge");
});
