// SPDX-License-Identifier: Apache-2.0
import { useState, type ReactNode } from "react";
import { ExternalLink } from "lucide-react";
import { cn } from "@/lib/utils";
import { CodeBlock, Command, CopyField } from "./shared/Copy";

interface ClientGuide {
  id: string;
  name: string;
  docs: string;
  steps: (url: string) => ReactNode[];
  note?: ReactNode;
}

const SERVER_NAME = "vynodea";

const guides: ClientGuide[] = [
  {
    id: "claude",
    name: "Claude",
    docs: "https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors-using-remote-mcp",
    steps: (url) => [
      <>In Claude on the web or desktop, open <b>Customize</b> &gt; <b>Connectors</b> and choose <b>Add custom connector</b>.</>,
      <>
        Paste the URL and add it. Keep the sign-in method on OAuth.
        <CopyField label="MCP URL" value={url} className="mt-2" />
      </>,
      <>Claude opens vynodea.dev. Sign in and approve.</>,
    ],
    note: <>On Team and Enterprise plans an owner adds the connector under Organization settings, then each member clicks Connect.</>,
  },
  {
    id: "claude-code",
    name: "Claude Code",
    docs: "https://code.claude.com/docs/en/mcp",
    steps: (url) => [
      <>
        Add the server:
        <Command command={`claude mcp add --transport http ${SERVER_NAME} ${url}`} className="mt-2" />
      </>,
      <>Start Claude Code, run <code className="font-mono text-[13px]">/mcp</code>, pick {SERVER_NAME} and sign in in the browser.</>,
    ],
  },
  {
    id: "chatgpt",
    name: "ChatGPT",
    docs: "https://help.openai.com/en/articles/12584461-developer-mode-and-full-mcp-connectors-in-chatgpt-beta",
    steps: (url) => [
      <>In ChatGPT on the web, open the apps settings and add a custom MCP server. Some plans need developer mode turned on first.</>,
      <>
        Name it Vynodea, paste the URL and choose OAuth.
        <CopyField label="MCP URL" value={url} className="mt-2" />
      </>,
      <>ChatGPT opens vynodea.dev. Sign in and approve.</>,
    ],
    note: <>Custom MCP servers depend on your ChatGPT plan and OpenAI changes this often. Check the linked help page if the menu looks different.</>,
  },
  {
    id: "codex",
    name: "Codex",
    docs: "https://learn.chatgpt.com/docs/extend/mcp?surface=cli",
    steps: (url) => [
      <>
        Add the server:
        <Command command={`codex mcp add ${SERVER_NAME} --url ${url}`} className="mt-2" />
      </>,
      <>
        If Codex doesn&apos;t open the browser by itself, sign in with:
        <Command command={`codex mcp login ${SERVER_NAME}`} className="mt-2" />
      </>,
    ],
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    docs: "https://geminicli.com/docs/tools/mcp-server/",
    steps: (url) => [
      <>
        Add the server:
        <Command command={`gemini mcp add --transport http ${SERVER_NAME} ${url}`} className="mt-2" />
      </>,
      <>Start Gemini CLI and run <code className="font-mono text-[13px]">/mcp auth {SERVER_NAME}</code> to sign in.</>,
    ],
    note: <>Sign-in needs a browser on the same machine, so it won&apos;t work over a plain SSH session.</>,
  },
  {
    id: "antigravity",
    name: "Antigravity",
    docs: "https://antigravity.google/docs/mcp?tab=cli",
    steps: (url) => [
      <>
        Add the server:
        <Command command={`agy mcp add ${SERVER_NAME} ${url}`} className="mt-2" />
      </>,
      <>Run <code className="font-mono text-[13px]">/mcp</code>, select {SERVER_NAME} and choose <b>Authenticate</b>.</>,
      <>Approve in the browser, then paste the code it shows back into the terminal.</>,
    ],
  },
  {
    id: "cursor",
    name: "Cursor",
    docs: "https://cursor.com/docs/context/mcp",
    steps: (url) => [
      <>
        Add this to <code className="font-mono text-[13px]">~/.cursor/mcp.json</code>:
        <CodeBlock code={JSON.stringify({ mcpServers: { [SERVER_NAME]: { url } } }, null, 2)} className="mt-2" />
      </>,
      <>Open Cursor Settings &gt; MCP and sign in when Cursor asks.</>,
    ],
  },
  {
    id: "other",
    name: "Other",
    docs: "https://github.com/Oct4Pie/vynodea/blob/main/docs/clients.md",
    steps: (url) => [
      <>
        Any client that supports remote MCP servers over HTTP with OAuth can use this URL.
        <CopyField label="MCP URL" value={url} className="mt-2" />
      </>,
      <>
        For a client that can only reach localhost, sign in once and run a local proxy:
        <CodeBlock code={`vynodea connect ${url}\nvynodea proxy --local-port 3939`} className="mt-2" />
        Then point the client at http://127.0.0.1:3939/mcp.
      </>,
    ],
  },
];

export function ClientSetup({ mcpUrl }: { mcpUrl: string }) {
  const [selected, setSelected] = useState(guides[0].id);
  const guide = guides.find((g) => g.id === selected) ?? guides[0];

  return (
    <div className="flex flex-col gap-5">
      <div role="tablist" aria-label="MCP client" className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-1">
        {guides.map((g) => (
          <button
            key={g.id}
            type="button"
            role="tab"
            aria-selected={g.id === selected}
            onClick={() => setSelected(g.id)}
            className={cn(
              "shrink-0 cursor-pointer rounded-lg border px-3 py-1.5 text-sm font-medium transition-colors",
              g.id === selected
                ? "border-primary bg-accent text-accent-foreground"
                : "border-transparent text-muted-foreground hover:bg-secondary hover:text-foreground"
            )}
          >
            {g.name}
          </button>
        ))}
      </div>

      <div role="tabpanel" className="flex flex-col gap-4">
        <ol className="flex flex-col gap-4">
          {guide.steps(mcpUrl).map((step, index) => (
            <li key={index} className="flex gap-3 text-sm leading-relaxed">
              <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-secondary text-xs font-semibold text-muted-foreground">
                {index + 1}
              </span>
              <div className="min-w-0 flex-1 pt-0.5">{step}</div>
            </li>
          ))}
        </ol>
        {guide.note ? <p className="text-sm text-muted-foreground">{guide.note}</p> : null}
        <a href={guide.docs} target="_blank" rel="noreferrer" className="inline-flex w-fit items-center gap-1.5 text-sm text-primary hover:underline">
          {guide.name === "Other" ? "Client setup notes" : `${guide.name} docs`}
          <ExternalLink className="size-3.5" />
        </a>
      </div>
    </div>
  );
}
