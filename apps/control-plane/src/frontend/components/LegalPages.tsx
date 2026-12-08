// SPDX-License-Identifier: Apache-2.0
import { useEffect, type ReactNode } from "react";
import { legalPagePaths, TERMS_VERSION } from "@vynodea/shared";
import { getInitialTheme } from "./shared";

export type LegalPage = keyof typeof legalPagePaths;

const CONTACT = "contact@oct4pie.me";

const lastUpdated = new Date(`${TERMS_VERSION}T00:00:00Z`).toLocaleDateString("en-US", {
  timeZone: "UTC",
  year: "numeric",
  month: "long",
  day: "numeric",
});

export function legalPageForPath(pathname: string): LegalPage | undefined {
  for (const page of Object.keys(legalPagePaths) as LegalPage[]) {
    if (legalPagePaths[page] === pathname) return page;
  }
  return undefined;
}

export function LegalLinks({ className = "" }: { className?: string }) {
  return (
    <span className={`flex items-center gap-4 ${className}`}>
      <a href={legalPagePaths.terms} className="hover:text-foreground">Terms</a>
      <a href={legalPagePaths.acceptableUse} className="hover:text-foreground">Acceptable use</a>
      <a href={legalPagePaths.privacy} className="hover:text-foreground">Privacy</a>
    </span>
  );
}

export function LegalPageView({ page }: { page: LegalPage }) {
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", getInitialTheme() ? "dark" : "light");
    document.title = `${titles[page]} - Vynodea`;
  }, [page]);

  return (
    <div className="min-h-screen bg-background">
      <header className="flex justify-center border-b px-4">
        <div className="flex h-14 w-full max-w-3xl items-center">
          <a href="/" className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary text-primary-foreground font-bold text-sm">V</div>
            <span className="font-semibold text-lg tracking-tight">Vynodea</span>
          </a>
        </div>
      </header>
      <main className="flex justify-center px-4 py-12">
        <article className="flex w-full max-w-3xl flex-col gap-4 text-[15px] leading-7">
          <div className="flex flex-col gap-1 pb-4">
            <h1 className="text-3xl font-bold tracking-tight">{titles[page]}</h1>
            <p className="text-sm text-muted-foreground">Last updated {lastUpdated}</p>
          </div>
          {content[page]}
        </article>
      </main>
      <footer className="flex justify-center border-t px-4">
        <div className="flex h-14 w-full max-w-3xl items-center justify-between text-xs text-muted-foreground">
          <span>Run by oct4pie</span>
          <LegalLinks />
        </div>
      </footer>
    </div>
  );
}

const titles: Record<LegalPage, string> = {
  terms: "Terms of use",
  acceptableUse: "Acceptable use policy",
  privacy: "Privacy",
};

function H2({ children }: { children: ReactNode }) {
  return <h2 className="pt-4 text-lg font-semibold">{children}</h2>;
}

function List({ children }: { children: ReactNode }) {
  return <ul className="flex list-disc flex-col gap-1 pl-5">{children}</ul>;
}

function Mail() {
  return (
    <a href={`mailto:${CONTACT}`} className="text-primary underline-offset-4 hover:underline">
      {CONTACT}
    </a>
  );
}

function Link({ to, children }: { to: string; children: ReactNode }) {
  return (
    <a href={to} className="text-primary underline-offset-4 hover:underline">
      {children}
    </a>
  );
}

const content: Record<LegalPage, ReactNode> = {
  terms: (
    <>
      <p>
        These terms cover the hosted Vynodea service at vynodea.dev: accounts, the dashboard, sign-in for MCP clients, and the relay that
        serves runtime URLs such as <code>name-rt.vynodea.dev</code>. The service is run by oct4pie. By creating an account or using the
        service you agree to these terms and to the <Link to={legalPagePaths.acceptableUse}>Acceptable use policy</Link>. The Vynodea source
        code is licensed separately under Apache-2.0, and these terms don&apos;t change that license.
      </p>

      <H2>A free service, as is</H2>
      <p>
        Vynodea is free. It is provided as is and as available, without warranties of any kind, express or implied, including fitness for a
        particular purpose and non-infringement. We don&apos;t promise that the service will be available, fast, or free of errors, or that it
        will keep any data. It can go down, change, or stop.
      </p>

      <H2>Your account, runtimes and agents</H2>
      <p>
        You must be at least 13 years old to use Vynodea. Keep your password safe. You are responsible for what happens under your account. Your runtime runs on your own machine, and you
        are responsible for what it and the agents connected to it do, including actions they take on other systems. You must have the
        right to use the code, repositories and data you connect.
      </p>

      <H2>Limits, suspension and deletion</H2>
      <p>
        We set limits, such as how many runtimes an account can have and how many requests the relay accepts, and we may change them at
        any time. We may suspend or delete accounts and runtimes that break these terms or the Acceptable use policy, or that harm the
        service or other people. We will usually say why, but we may act first when there is a risk of harm. You can stop using the service
        whenever you like.
      </p>

      <H2>Limitation of liability</H2>
      <p>
        To the extent the law allows, oct4pie is not liable for any indirect, incidental, special or consequential damages, or for lost
        profits, data or goodwill, that come from your use of the service or from not being able to use it. Our total liability for any
        claim about the service is limited to US$50.
      </p>

      <H2>Changes</H2>
      <p>
        We may update these terms. The new version will be posted on this page with a new date, and the dashboard will ask you to accept
        it. Using the service after a change means you accept the new terms.
      </p>

      <H2>Law and contact</H2>
      <p>
        These terms are governed by the laws of the State of California, USA, without regard to its conflict of law rules. Questions go
        to <Mail />.
      </p>
    </>
  ),
  acceptableUse: (
    <>
      <p>
        This policy is part of the <Link to={legalPagePaths.terms}>Terms of use</Link>. It applies to you, to the agents you connect, and to
        anything reachable through your runtimes.
      </p>

      <H2>Don&apos;t use Vynodea to</H2>
      <List>
        <li>break the law, or help someone else break it;</li>
        <li>spread malware, run phishing, or send spam;</li>
        <li>scan, probe or attack other systems or networks, including denial of service;</li>
        <li>mine cryptocurrency;</li>
        <li>store or send content that infringes someone else&apos;s copyright, trademark or other rights;</li>
        <li>store or send content that sexually exploits or endangers minors;</li>
        <li>access, or try to access, other users&apos; runtimes, accounts or data.</li>
      </List>

      <H2>Don&apos;t work around the limits</H2>
      <List>
        <li>Don&apos;t try to bypass the runtime limits, rate limits or request size limits.</li>
        <li>
          The relay carries MCP traffic between your MCP clients and your own runtime. Don&apos;t use it for anything else, and don&apos;t
          try to get past its MCP-only checks, for example by tunneling other protocols or serving web pages.
        </li>
        <li>Don&apos;t open several accounts, or share or resell an account, to get more than your share of capacity.</li>
        <li>Don&apos;t resell access to the service or put unreasonable load on it.</li>
      </List>

      <H2>Security research</H2>
      <p>
        If you find a vulnerability, report it privately through the repository&apos;s{" "}
        <Link to="https://github.com/Oct4Pie/vynodea/security">security page</Link> or to <Mail />. Don&apos;t test it against other
        users&apos; accounts or runtimes.
      </p>

      <H2>Reporting abuse</H2>
      <p>
        Email <Mail /> with the runtime URL or account involved, what happened, when it happened (with a time zone), and any logs or
        screenshots you have. We read every report.
      </p>

      <H2>What we do about it</H2>
      <p>
        Depending on what happened, we may disconnect a runtime, delete it, or suspend or delete the account. We usually explain why, but
        we may act without notice when there is a risk of harm to others or to the service. We report illegal activity and illegal
        content to the authorities, and we give them the account and runtime details we have.
      </p>
    </>
  ),
  privacy: (
    <>
      <p>
        This note covers the hosted service at vynodea.dev, run by oct4pie. If you run your own copy of Vynodea, your data stays with
        you and this note doesn&apos;t apply.
      </p>

      <H2>What we store</H2>
      <List>
        <li>
          Your account: email address, name, a password hash (never the password), sign-in sessions with their timestamps, and when you
          accepted these terms. If you sign in with GitHub, also your GitHub user ID and avatar URL.
        </li>
        <li>
          OAuth: the MCP clients you sign in with (name and redirect URLs) and the grants you approve, stored as hashes with the runtime,
          scopes and timestamps.
        </li>
        <li>
          Runtimes: names, public URLs, the tunnel URL your connector reports, status and timestamps. A copy of the runtime record is
          also written to storage when a runtime is reserved and each time its connector checks in. Deleted runtimes stay as records so
          their names are not reused right away.
        </li>
        <li>
          GitHub App, if you connect it: the installation, account name and the list of repositories it can access. Short-lived GitHub
          tokens are created on request and not stored.
        </li>
        <li>Usage: the number of MCP requests each runtime gets per day, kept for 90 days.</li>
        <li>Admin actions: a log of actions admins take on accounts and runtimes, with the reason given.</li>
      </List>

      <H2>MCP traffic</H2>
      <p>
        Requests to your runtime URL pass through the relay to the runtime on your machine. Vynodea does not store or log their contents.
        The relay checks that messages are MCP and counts them. If it blocks a response from a runtime, it logs the runtime name and ID,
        the HTTP status and the reason, not the content. Errors in the dashboard API are logged with the method, path, status and a short
        message.
      </p>

      <H2>Cloudflare and Google Fonts</H2>
      <p>
        The service runs on Cloudflare, which processes every request as our host, including your IP address, and keeps request logs for
        a short time under its own privacy policy. Rate limits use your IP address, but we don&apos;t store it. Your runtime&apos;s tunnel
        is a Cloudflare quick tunnel that you start. The dashboard loads fonts from Google Fonts, so Google sees your IP address when the
        page loads.
      </p>

      <H2>Email, ads and tracking</H2>
      <p>
        We use your email only for sign-in, verification, password resets and service notices. We don&apos;t sell your data, show ads, or use
        analytics or tracking. We share it only when we report illegal activity to the authorities or the law requires it. The dashboard sets one session cookie and remembers your theme in your browser.
      </p>

      <H2>Deleting your account</H2>
      <p>
        There is no delete button yet. Email <Mail /> from the address on the account and we will delete the account and its data within 30 days. You can
        delete runtimes and disconnect apps from the dashboard at any time.
      </p>

      <H2>Changes</H2>
      <p>Changes to this note will be posted here with a new date.</p>
    </>
  ),
};
