// SPDX-License-Identifier: Apache-2.0
import type { ReactNode } from "react";
import { ArrowRight, Box, GitPullRequest, ScrollText, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { GithubIcon, Logo, REPO_URL } from "./shared/Brand";
import { CopyButton } from "./shared/Copy";
import { LegalLinks } from "./LegalPages";

const clients = ["Claude", "ChatGPT", "Codex", "Gemini CLI", "Antigravity", "Cursor", "Grok"];

const steps: { title: string; body: ReactNode; command?: string }[] = [
  { title: "Install and start Vynodea", body: "Needs Node 22 or newer and Docker.", command: "npm install -g @vynodea/cli\nvynodea start" },
  { title: "Link your machine", body: "Sign in here from the CLI and pick a runtime URL.", command: "vynodea remote login" },
  { title: "Connect", body: "Keep this running. Your runtime URL now reaches your machine.", command: "vynodea remote connect" },
  { title: "Add the URL to your client", body: "Paste the MCP URL into Claude, ChatGPT or any other client and sign in once." },
];

export function LandingPage() {
  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-40 border-b bg-background/85 backdrop-blur">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
          <Logo href="/" />
          <nav className="flex items-center gap-1 sm:gap-2">
            <Button variant="ghost" size="sm" asChild className="hidden sm:inline-flex">
              <a href={REPO_URL} target="_blank" rel="noreferrer">
                <GithubIcon className="size-4" />
                GitHub
              </a>
            </Button>
            <Button variant="ghost" size="sm" asChild>
              <a href="#/signin">Sign in</a>
            </Button>
            <Button size="sm" asChild>
              <a href="#/signup">Get started</a>
            </Button>
          </nav>
        </div>
      </header>

      <main>
        <section className="mx-auto grid max-w-6xl gap-12 px-4 pt-16 pb-20 sm:px-6 sm:pt-24 lg:grid-cols-[1.1fr_1fr] lg:items-center lg:gap-16">
          <div className="flex flex-col gap-6">
            <p className="text-sm font-medium text-primary">Open source MCP server for your own machine</p>
            <h1 className="text-4xl leading-[1.1] font-semibold tracking-tight text-balance sm:text-5xl">
              Turn any MCP client into a coding agent on your computer
            </h1>
            <p className="max-w-xl text-lg leading-relaxed text-muted-foreground">
              Vynodea runs on your machine and gives Claude, ChatGPT, Codex and other MCP clients tools to edit files, run commands and open
              pull requests. Agents work in your folders or in Docker containers, in the access mode you pick.
            </p>
            <div className="flex flex-col gap-3 sm:flex-row">
              <Button size="lg" asChild>
                <a href="#/signup">
                  Get started
                  <ArrowRight />
                </a>
              </Button>
              <Button size="lg" variant="outline" asChild>
                <a href={`${REPO_URL}#quick-start`} target="_blank" rel="noreferrer">
                  Read the quick start
                </a>
              </Button>
            </div>
          </div>
          <TerminalPreview />
        </section>

        <section className="border-y bg-card">
          <div className="mx-auto flex max-w-6xl flex-col gap-4 px-4 py-8 sm:flex-row sm:items-center sm:gap-8 sm:px-6">
            <p className="shrink-0 text-sm text-muted-foreground">Works with</p>
            <ul className="flex flex-wrap gap-x-6 gap-y-2 text-[15px] font-medium">
              {clients.map((client) => (
                <li key={client}>{client}</li>
              ))}
            </ul>
          </div>
        </section>

        <section className="mx-auto max-w-6xl px-4 py-20 sm:px-6">
          <div className="flex max-w-2xl flex-col gap-3">
            <h2 className="text-3xl font-semibold tracking-tight">What vynodea.dev does</h2>
            <p className="text-lg text-muted-foreground">
              Web clients like ChatGPT and claude.ai can&apos;t reach localhost. This free relay gives your machine a stable HTTPS address and
              handles sign-in, so they can. Your code and commands stay on your machine.
            </p>
          </div>
          <div className="mt-12 grid gap-4 sm:grid-cols-2">
            <Feature icon={<Box />} title="Your folders or containers">
              Open a folder on your machine or run it in a container. Read-only, workspace-write or full access, your choice per workspace.
            </Feature>
            <Feature icon={<ShieldCheck />} title="Approvals">
              Rules in a config file decide which commands need a yes from you, like git push or rm -rf. Edit them to fit.
            </Feature>
            <Feature icon={<ScrollText />} title="Audit log">
              Every tool call is recorded with its arguments and result. Read it in the local dashboard.
            </Feature>
            <Feature icon={<GitPullRequest />} title="Pull requests">
              Agents draft pull requests through a GitHub App. Its short-lived tokens stay in the runtime, never in the workspace.
            </Feature>
          </div>
        </section>

        <section className="border-t bg-card">
          <div className="mx-auto max-w-6xl px-4 py-20 sm:px-6">
            <h2 className="text-3xl font-semibold tracking-tight">Set up in four steps</h2>
            <ol className="mt-10 grid gap-8 md:grid-cols-2 lg:grid-cols-4">
              {steps.map((step, index) => (
                <li key={step.title} className="flex flex-col gap-3">
                  <span className="flex size-8 items-center justify-center rounded-full border text-sm font-semibold">{index + 1}</span>
                  <h3 className="font-semibold">{step.title}</h3>
                  <p className="text-sm text-muted-foreground">{step.body}</p>
                  {step.command ? (
                    <pre className="overflow-x-auto rounded-lg border bg-code px-3 py-2 font-mono text-[13px] leading-relaxed">{step.command}</pre>
                  ) : null}
                </li>
              ))}
            </ol>
            <div className="mt-12 flex flex-col gap-3 sm:flex-row sm:items-center">
              <Button size="lg" asChild>
                <a href="#/signup">Create a free account</a>
              </Button>
              <p className="text-sm text-muted-foreground">
                Prefer your own domain? <a href={`${REPO_URL}/blob/main/docs/self-hosting.md`} className="text-primary hover:underline">Self-host it.</a>
              </p>
            </div>
          </div>
        </section>
      </main>

      <footer className="border-t">
        <div className="mx-auto flex max-w-6xl flex-col gap-3 px-4 py-8 text-sm text-muted-foreground sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <span>Vynodea is open source under Apache-2.0.</span>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <a href={REPO_URL} className="hover:text-foreground" target="_blank" rel="noreferrer">
              GitHub
            </a>
            <LegalLinks />
          </div>
        </div>
      </footer>
    </div>
  );
}

function Feature({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <Card className="flex gap-4 p-6">
      <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-accent text-accent-foreground [&_svg]:size-[18px]">{icon}</div>
      <div className="flex flex-col gap-1">
        <h3 className="font-semibold">{title}</h3>
        <p className="text-sm leading-relaxed text-muted-foreground">{children}</p>
      </div>
    </Card>
  );
}

function TerminalPreview() {
  const commands = "vynodea remote login\nvynodea remote connect";
  return (
    <div className="overflow-hidden rounded-xl border bg-[oklch(0.19_0.006_270)] text-[oklch(0.92_0.005_270)] shadow-xl shadow-black/5 dark:bg-code">
      <div className="flex items-center justify-between border-b border-white/10 px-4 py-2.5">
        <div className="flex gap-1.5">
          <span className="size-2.5 rounded-full bg-white/20" />
          <span className="size-2.5 rounded-full bg-white/20" />
          <span className="size-2.5 rounded-full bg-white/20" />
        </div>
        <CopyButton text={commands} label="Copy commands" className="size-7 text-white/60 hover:bg-white/10 hover:text-white" />
      </div>
      <pre className="overflow-x-auto p-5 font-mono text-[13px] leading-7">
        <span className="text-white/45">$ </span>vynodea remote login{"\n"}
        <span className="text-white/60">Opened Vynodea in your browser.</span>{"\n"}
        <span className="text-[oklch(0.8_0.15_152)]">Configured Vynodea Remote profile &apos;default&apos;.</span>{"\n"}
        <span className="text-white/60">Remote MCP URL </span>
        <span className="text-[oklch(0.8_0.1_276)]">https://ada-rt.vynodea.dev/mcp</span>{"\n"}
        {"\n"}
        <span className="text-white/45">$ </span>vynodea remote connect{"\n"}
      </pre>
    </div>
  );
}
