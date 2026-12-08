import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");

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
  assert.ok(indexCss.includes("@custom-variant dark"), "dark: utilities should follow the .dark class set by the theme toggle");
});

test("Legacy stylesheets are gone", async () => {
  await assert.rejects(() => readSource("apps/control-plane/src/frontend/styles.css"));
  await assert.rejects(() => readSource("apps/web/styles.css"));
  const main = await readSource("apps/control-plane/src/frontend/main.tsx");
  assert.ok(!main.includes("styles.css"), "main.tsx should not import the old stylesheet");
});

test("Local dashboard dark mode follows the .dark class", async () => {
  const css = await readSource("apps/web/src/index.css");
  assert.ok(css.includes("@custom-variant dark"), "dark: utilities should follow the .dark class");
  const app = await readSource("apps/web/src/App.tsx");
  assert.ok(!app.includes("data-theme"), "the theme is applied as a class, not a data attribute");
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
  assert.ok(landing.includes('href="#/signin"'), "Landing page should link to the sign-in page");
  assert.ok(landing.includes('href="#/signup"'), "Landing page should link to the sign-up page");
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

test("Runtime pages use Shadcn/ui Card", async () => {
  for (const file of ["RuntimeList.tsx", "RuntimeDetail.tsx"]) {
    const source = await readSource(`apps/control-plane/src/frontend/components/${file}`);
    assert.ok(source.includes('from "@/components/ui/card"'), `${file} should import Shadcn/ui Card`);
  }
});

test("utils.ts exports cn() helper for Tailwind class merging", async () => {
  const utils = await readSource("apps/control-plane/src/frontend/lib/utils.ts");
  assert.ok(utils.includes("export function cn"), "utils.ts should export cn function");
  assert.ok(utils.includes("clsx"), "cn should use clsx");
  assert.ok(utils.includes("twMerge"), "cn should use tailwind-merge");
});
