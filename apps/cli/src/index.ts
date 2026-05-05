#!/usr/bin/env node
import { Command } from "commander";
import { execa } from "execa";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import net from "node:net";
import path from "node:path";
import { createRuntimeController, loadConfig, runDashboardServer, runHttpMcpServer, runStdioMcpServer } from "@vynodea/server";
import { loadCloudProfile, startCloudLogin, startCloudProfile } from "./cloudProfile.js";
import { bootstrapProjectCloudflare, startCloudflareExposure } from "./cloudflare.js";
import { connectRemote, loadConnectionProfile, startProxy } from "./proxy.js";

const program = new Command();

program.name("vynodea").description("Integrated MCP server for safe coding-agent workspaces").version("0.1.0");

program
  .command("mcp")
  .description("Start an MCP server transport.")
  .option("--stdio", "Start stdio transport")
  .option("--runtime-log-level <level>", "Runtime log level: error, warn, info, debug, verbose")
  .action(async (options: { stdio?: boolean; runtimeLogLevel?: string }) => {
    if (!options.stdio) {
      throw new Error("Only --stdio is implemented in this MVP.");
    }
    if (options.runtimeLogLevel) process.env.VYNODEA_LOG_LEVEL = options.runtimeLogLevel;
    await runStdioMcpServer();
  });

program
  .command("doctor")
  .description("Check local runtime prerequisites.")
  .option("--remote <url>", "Check a remote MCP HTTP endpoint instead of local prerequisites")
  .action(async (options: { remote?: string }) => {
    if (options.remote) {
      const checks = await checkRemote(options.remote);
      for (const check of checks) {
        const marker = check.level;
        const detail = check.detail ? ` - ${check.detail}` : "";
        console.log(`${marker.padEnd(4)} ${check.label}${detail}`);
      }
      if (checks.some((check) => check.level === "fail")) process.exitCode = 1;
      return;
    }

    const config = loadConfig();
    const checks = [
      await checkCommand("node", ["--version"], "Node.js"),
      await checkCommand("pnpm", ["--version"], "pnpm"),
      await checkPlaywrightChromium(),
      await checkCommand("docker", ["--version"], "Docker CLI"),
      await checkCommand("docker", ["info", "--format", "{{.ServerVersion}}"], "Docker daemon"),
      await checkDockerSecurity(config.requireRootlessDocker),
      await checkWritable(config.dataDir, "Runtime data directory"),
      await checkPort(3939, "Local proxy port 3939")
    ];

    for (const check of checks) {
      const marker = check.level;
      const detail = check.detail ? ` - ${check.detail}` : "";
      console.log(`${marker.padEnd(4)} ${check.label}${detail}`);
    }

    console.log("\nMCP stdio config:");
    console.log(
      JSON.stringify(
        {
          command: "node",
          args: [fileURLToPath(import.meta.url), "mcp", "--stdio"]
        },
        null,
        2
      )
    );

    if (checks.some((check) => check.level === "fail")) {
      process.exitCode = 1;
    }
  });

program
  .command("start")
  .description("Print the local MVP start command.")
  .action(() => {
    console.log("Run `vynodea mcp --stdio` from an MCP client, or `pnpm dev:mcp` in this repo.");
  });

program
  .command("connect")
  .argument("<remote-url>", "Remote MCP endpoint, for example https://runtime.example.com/mcp")
  .description("Authorize and store a remote OAuth MCP connection profile for the local proxy.")
  .option("--name <name>", "Connection profile name", "default")
  .option("--callback-port <port>", "Loopback OAuth callback port", "3940")
  .option("--scope <scope...>", "OAuth scopes to request. Defaults to the server advertised scopes.")
  .option("--no-open", "Print the authorization URL instead of opening a browser.")
  .action(async (remoteUrl: string, options: { name: string; callbackPort: string; scope?: string[]; open?: boolean }) => {
    const profile = await connectRemote({
      remoteUrl,
      name: options.name,
      callbackPort: Number(options.callbackPort),
      scopes: options.scope,
      openBrowser: options.open
    });
    console.log(`Connected profile '${profile.name}' to ${profile.remoteUrl}`);
  });

const connection = program.command("connection").description("Manage remote connection profiles.");

connection
  .command("current")
  .description("Show the active remote connection profile.")
  .action(async () => {
    const profile = await loadConnectionProfile();
    console.log(JSON.stringify(redactProfile(profile), null, 2));
  });

program
  .command("proxy")
  .description("Start a no-auth localhost MCP proxy to the current remote OAuth connection.")
  .option("--profile <name>", "Connection profile name")
  .option("--local-host <host>", "Loopback bind host", "127.0.0.1")
  .option("--local-port <port>", "Loopback bind port", "3939")
  .action(async (options: { profile?: string; localHost: string; localPort: string }) => {
    const handle = await startProxy({
      profileName: options.profile,
      localHost: options.localHost,
      localPort: Number(options.localPort)
    });
    console.log(`Local MCP proxy listening at ${handle.url}`);
    await new Promise<void>((resolve) => {
      const shutdown = () => {
        void handle.close().finally(resolve);
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
  });

const expose = program.command("expose").description("Expose the runtime through a supported public ingress.");

const cloud = program.command("cloud").description("Configure and run Vynodea Cloud hosted runtime connectors.");

cloud
  .command("login")
  .description("Open Vynodea Cloud onboarding and save the local connector profile.")
  .option("--control-url <url>", "Vynodea control-plane origin", "https://vynodea.dev")
  .option("--profile <name>", "Local cloud profile name", "default")
  .option("--callback-port <port>", "Loopback setup callback port", "3950")
  .option("--no-open", "Print the onboarding URL instead of opening a browser")
  .action(async (options: { controlUrl: string; profile: string; callbackPort: string; open?: boolean }) => {
    const profile = await startCloudLogin({
      controlUrl: options.controlUrl,
      profileName: options.profile,
      callbackPort: Number(options.callbackPort),
      openBrowser: options.open
    });
    console.log(`Configured Vynodea Cloud profile '${profile.name}'.`);
    console.log(`Remote MCP URL: ${profile.mcpUrl}`);
  });

cloud
  .command("current")
  .description("Show the current Vynodea Cloud connector profile.")
  .option("--profile <name>", "Local cloud profile name")
  .action(async (options: { profile?: string }) => {
    const profile = await loadCloudProfile(options.profile);
    console.log(JSON.stringify({ ...profile, connectorToken: "<redacted>" }, null, 2));
  });

cloud
  .command("start")
  .description("Start the local MCP runtime, quick tunnel, and hosted connector registration from a saved cloud profile.")
  .option("--profile <name>", "Local cloud profile name")
  .option("--local-host <host>", "Loopback bind host for the local MCP runtime", "127.0.0.1")
  .option("--local-port <port>", "Loopback bind port for the local MCP runtime", "3939")
  .option("--cloudflared-bin <path>", "cloudflared executable path", "cloudflared")
  .option("--log-level <level>", "cloudflared log level")
  .option("--runtime-log-level <level>", "Runtime log level: error, warn, info, debug, verbose")
  .option("--autoupdate", "Allow cloudflared to manage its own updates")
  .action(
    async (options: {
      profile?: string;
      localHost: string;
      localPort: string;
      cloudflaredBin: string;
      logLevel?: string;
      runtimeLogLevel?: string;
      autoupdate?: boolean;
    }) => {
      if (options.runtimeLogLevel) process.env.VYNODEA_LOG_LEVEL = options.runtimeLogLevel;
      const handle = await startCloudProfile({
        profileName: options.profile,
        localHost: options.localHost,
        localPort: Number(options.localPort),
        cloudflaredBin: options.cloudflaredBin,
        logLevel: options.logLevel,
        noAutoupdate: !options.autoupdate
      });
      console.log(`MCP runtime listening locally at ${handle.localUrl}/mcp`);
      console.log(`Remote MCP URL: ${handle.publicUrl}/mcp`);
      console.log(`Runtime log: ${loadConfig().runtimeLogPath}`);
      const stop = async (exitCode = 0) => {
        process.exitCode = exitCode;
        process.off("SIGINT", onSigint);
        process.off("SIGTERM", onSigterm);
        await handle.close();
      };
      const onSigint = () => void stop(0);
      const onSigterm = () => void stop(0);
      process.once("SIGINT", onSigint);
      process.once("SIGTERM", onSigterm);
      try {
        await handle.tunnel.exited;
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        await stop(1);
        return;
      }
      await stop(0);
    }
  );

expose
  .command("cloudflare")
  .description("Start the local OAuth MCP HTTP runtime and attach a Cloudflare Tunnel replica.")
  .option("--hostname <hostname>", "Public Cloudflare hostname, for example runtime.example.com")
  .option("--bootstrap-secret <secret>", "Setup secret required for local OAuth mode")
  .option("--auth <mode>", "OAuth mode: central or local. Defaults to central for hosted connector/BYO token mode and local otherwise")
  .option("--central-issuer <url>", "Central OAuth issuer URL", "https://vynodea.dev")
  .option("--central-jwks-uri <url>", "Central OAuth JWKS URL. Defaults to <issuer>/oauth/jwks")
  .option("--quick", "Use a random trycloudflare.com quick tunnel for temporary trials")
  .option("--register <url>", "Vynodea control-plane origin used to register a quick tunnel target")
  .option("--connector-token <token>", "Vynodea runtime connector token from the connection bundle")
  .option("--token <token>", "Cloudflare Tunnel token for BYO tunnel mode")
  .option("--runtime-log-level <level>", "Runtime log level: error, warn, info, debug, verbose")
  .option("--tunnel <nameOrUuid>", "Locally-managed Cloudflare Tunnel name or UUID")
  .option("--project-local", "Create and reuse a project-local .cloudflared/ setup under the current working directory")
  .option("--tunnel-name <name>", "Tunnel name to use when bootstrapping project-local Cloudflare config")
  .option("--overwrite-dns", "Overwrite the Cloudflare DNS route during project-local bootstrap")
  .option("--config-path <path>", "Existing cloudflared config file to run instead of generating one")
  .option("--credentials-file <path>", "Locally-managed Cloudflare Tunnel credentials JSON path")
  .option("--public-url <url>", "Public runtime origin. Defaults to https://<hostname>")
  .option("--local-host <host>", "Loopback bind host for the local MCP runtime", "127.0.0.1")
  .option("--local-port <port>", "Loopback bind port for the local MCP runtime", "3939")
  .option("--cloudflared-bin <path>", "cloudflared executable path", "cloudflared")
  .option("--log-level <level>", "cloudflared log level")
  .option("--autoupdate", "Allow cloudflared to manage its own updates")
  .action(
    async (options: {
      hostname?: string;
      bootstrapSecret?: string;
      auth?: "central" | "local";
      centralIssuer?: string;
      centralJwksUri?: string;
      quick?: boolean;
      register?: string;
      connectorToken?: string;
      token?: string;
      tunnel?: string;
      projectLocal?: boolean;
      tunnelName?: string;
      overwriteDns?: boolean;
      configPath?: string;
      credentialsFile?: string;
      publicUrl?: string;
      localHost: string;
      localPort: string;
      cloudflaredBin: string;
      logLevel?: string;
      runtimeLogLevel?: string;
      autoupdate?: boolean;
    }) => {
      if (options.runtimeLogLevel) process.env.VYNODEA_LOG_LEVEL = options.runtimeLogLevel;
      if (options.quick && options.projectLocal) {
        throw new Error("Choose either --quick or --project-local, not both.");
      }
      if (options.projectLocal && !options.hostname) {
        throw new Error("Project-local Cloudflare bootstrap requires --hostname.");
      }
      const exposureOptions = options.projectLocal
        ? await bootstrapProjectCloudflare({
            hostname: options.hostname!,
            publicUrl: options.publicUrl,
            bootstrapSecret: options.bootstrapSecret,
            authMode: options.auth,
            centralIssuer: options.centralIssuer,
            centralJwksUri: options.centralJwksUri,
            localHost: options.localHost,
            localPort: Number(options.localPort),
            cloudflaredBin: options.cloudflaredBin,
            logLevel: options.logLevel,
            noAutoupdate: !options.autoupdate,
            tunnelName: options.tunnelName,
            overwriteDns: options.overwriteDns
          })
        : {
            quick: options.quick,
            hostname: options.hostname,
            publicUrl: options.publicUrl,
            localHost: options.localHost,
            localPort: Number(options.localPort),
            bootstrapSecret: options.bootstrapSecret,
            authMode: options.auth,
            centralIssuer: options.centralIssuer,
            centralJwksUri: options.centralJwksUri,
            registerUrl: options.register,
            connectorToken: options.connectorToken,
            cloudflaredBin: options.cloudflaredBin,
            logLevel: options.logLevel,
            noAutoupdate: !options.autoupdate,
            token: options.token,
            tunnel: options.tunnel,
            configPath: options.configPath,
            credentialsFile: options.credentialsFile
          };
      const handle = await startCloudflareExposure(exposureOptions);
      console.log(`MCP runtime listening locally at ${handle.localUrl}/mcp`);
      console.log(`Cloudflare public origin: ${handle.publicUrl}`);
      console.log(`OAuth metadata: ${handle.publicUrl}/.well-known/oauth-protected-resource`);
      console.log(`Runtime log: ${loadConfig().runtimeLogPath}`);
      if (options.quick) {
        console.log(`Cloudflare Tunnel mode: quick tunnel`);
        if (options.register) console.log(`Registered quick tunnel target with ${options.register}`);
        else console.log(`This URL is ephemeral and intended for short-lived trials.`);
      } else if (options.token) {
        console.log(`Cloudflare Tunnel mode: BYO token`);
      } else if (options.projectLocal) {
        console.log(`Cloudflare Tunnel mode: project-local bootstrap`);
        if (handle.tunnel.configPath) console.log(`Project config: ${handle.tunnel.configPath}`);
      } else if (options.configPath) {
        console.log(`Cloudflare Tunnel mode: existing local config`);
        console.log(`Using config: ${options.configPath}`);
      } else {
        console.log(`Cloudflare Tunnel mode: generated local config`);
        if (handle.tunnel.configPath) console.log(`Generated config: ${handle.tunnel.configPath}`);
      }
      console.log(`OAuth mode: ${options.auth ?? (options.register ? "central" : options.token ? "central" : "local")}`);
      const stop = async (exitCode = 0) => {
        process.exitCode = exitCode;
        process.off("SIGINT", onSigint);
        process.off("SIGTERM", onSigterm);
        await handle.close();
      };
      const onSigint = () => void stop(0);
      const onSigterm = () => void stop(0);
      process.once("SIGINT", onSigint);
      process.once("SIGTERM", onSigterm);
      try {
        await handle.tunnel.exited;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(message);
        await stop(1);
        return;
      }
      await stop(0);
    }
  );

program
  .command("dashboard")
  .description("Start the local operator dashboard.")
  .option("--host <host>", "Loopback bind host", "127.0.0.1")
  .option("--port <port>", "Dashboard port", "3941")
  .option("--token <token>", "Dashboard access token required for remote/non-loopback access")
  .option("--runtime-log-level <level>", "Runtime log level: error, warn, info, debug, verbose")
  .action(async (options: { host: string; port: string; token?: string; runtimeLogLevel?: string }) => {
    if (options.token) process.env.VYNODEA_DASHBOARD_TOKEN = options.token;
    if (options.runtimeLogLevel) process.env.VYNODEA_LOG_LEVEL = options.runtimeLogLevel;
    const handle = await runDashboardServer({ host: options.host, port: Number(options.port) });
    console.log(`Dashboard listening at ${handle.url}`);
    console.log(`Runtime log: ${loadConfig().runtimeLogPath}`);
    await new Promise<void>((resolve) => {
      const shutdown = () => {
        void handle.close().finally(resolve);
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
  });

const template = program.command("template").description("Manage workspace templates.");

template
  .command("list")
  .description("List available workspace templates.")
  .action(async () => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.listTemplates(), null, 2));
  });

const workspace = program.command("workspace").description("Manage local workspaces.");

workspace
  .command("list")
  .description("List workspaces.")
  .action(async () => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.listWorkspaces(), null, 2));
  });

workspace
  .command("create")
  .argument("<name>", "Workspace name")
  .option("--project <name>", "Project name")
  .option("--template <name>", "Template name")
  .description("Create a workspace.")
  .action(async (name: string, options: { project?: string; template?: string }) => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.createWorkspace({ name, projectName: options.project, template: options.template }), null, 2));
  });

workspace
  .command("switch")
  .argument("<workspace>", "Workspace id, name, or slug")
  .description("Switch the active workspace.")
  .action(async (workspaceIdOrName: string) => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.switchWorkspace(workspaceIdOrName), null, 2));
  });

workspace
  .command("current")
  .description("Show the active workspace.")
  .action(async () => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.currentWorkspace(), null, 2));
  });

workspace
  .command("status")
  .description("Show active workspace status.")
  .action(async () => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.status(), null, 2));
  });

workspace
  .command("storage")
  .description("Show active workspace repo usage, snapshot usage, and quota status.")
  .action(async () => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.storageStatus(), null, 2));
  });

workspace
  .command("start")
  .description("Start the active workspace container.")
  .action(async () => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.startWorkspace(), null, 2));
  });

workspace
  .command("stop")
  .description("Stop the active workspace container.")
  .action(async () => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.stopWorkspace(), null, 2));
  });

workspace
  .command("snapshots")
  .description("List snapshots for the active workspace.")
  .action(async () => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.snapshots(), null, 2));
  });

workspace
  .command("snapshot")
  .description("Create a snapshot for the active workspace.")
  .option("--label <label>", "Optional snapshot label")
  .action(async (options: { label?: string }) => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.createSnapshot({ label: options.label }), null, 2));
  });

workspace
  .command("restore")
  .description("Restore the active workspace from a snapshot. Defaults to the latest snapshot.")
  .argument("[snapshotId]", "Snapshot id to restore")
  .requiredOption("--approval-id <approvalId>", "Approved workspace.restore approval id")
  .action(async (snapshotId: string | undefined, options: { approvalId: string }) => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.restoreSnapshot({ snapshotId, approvalId: options.approvalId }), null, 2));
  });

workspace
  .command("shell")
  .description("Open a shell in the active workspace container.")
  .action(async () => {
    const controller = createRuntimeController();
    const current = await controller.status();
    if (current.status !== "running") {
      await controller.startWorkspace(current.id);
    }
    await execa("docker", ["exec", "-it", current.containerName ?? `vynodea_${current.id}_dev`, "bash"], { stdio: "inherit" });
  });

const github = program.command("github").description("Manage GitHub-backed repo sources without exposing remotes to agents.");

const githubRepo = github.command("repo").description("Manage user-approved GitHub repository sources.");

githubRepo
  .command("list")
  .description("List GitHub repo sources.")
  .action(async () => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.listGithubRepositories(), null, 2));
  });

githubRepo
  .command("add")
  .argument("<fullName>", "GitHub repository full name, for example owner/repo")
  .option("--clone-url <url>", "Clone URL. Defaults to https://github.com/<owner>/<repo>.git")
  .option("--default-branch <branch>", "Default branch", "main")
  .option("--target-branch <branch>", "Target branch for prepared workspaces")
  .option("--installation-id <id>", "GitHub App installation id metadata")
  .description("Add or update a repo source that agents can prepare as a workspace.")
  .action(async (fullName: string, options: { cloneUrl?: string; defaultBranch?: string; targetBranch?: string; installationId?: string }) => {
    const controller = createRuntimeController();
    console.log(
      JSON.stringify(
        await controller.addGithubRepository({
          fullName,
          cloneUrl: options.cloneUrl,
          defaultBranch: options.defaultBranch,
          targetBranch: options.targetBranch,
          installationId: options.installationId
        }),
        null,
        2
      )
    );
  });

github
  .command("prepare")
  .argument("<repo>", "Repo source id or owner/repo")
  .option("--workspace <name>", "Workspace name")
  .option("--project <name>", "Project name")
  .option("--target-branch <branch>", "Target branch")
  .option("--auth-token <token>", "Short-lived app-layer token used for this clone only")
  .description("Prepare a single-branch workspace from a repo source and strip remotes before agent use.")
  .action(async (repo: string, options: { workspace?: string; project?: string; targetBranch?: string; authToken?: string }) => {
    const controller = createRuntimeController();
    const isFullName = repo.includes("/");
    console.log(
      JSON.stringify(
        await controller.prepareGithubWorkspace({
          repoSourceId: isFullName ? undefined : repo,
          fullName: isFullName ? repo : undefined,
          workspaceName: options.workspace,
          projectName: options.project,
          targetBranch: options.targetBranch,
          authToken: options.authToken
        }),
        null,
        2
      )
    );
  });

github
  .command("refresh")
  .option("--workspace <id>", "Workspace id. Defaults to active workspace")
  .option("--auth-token <token>", "Short-lived app-layer token used for this fetch only")
  .description("Refresh a clean GitHub-backed workspace from its source branch.")
  .action(async (options: { workspace?: string; authToken?: string }) => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.refreshGithubWorkspace({ workspaceId: options.workspace, authToken: options.authToken }), null, 2));
  });

github
  .command("publish-pr")
  .argument("<draftId>", "Internal PR draft id")
  .option("--ready", "Create a normal PR instead of a GitHub draft PR")
  .option("--installation-token <token>", "Short-lived installation token for this publish only")
  .description("Publish an internal PR draft to GitHub through the app-layer credentials.")
  .action(async (draftId: string, options: { ready?: boolean; installationToken?: string }) => {
    const controller = createRuntimeController();
    console.log(
      JSON.stringify(
        await controller.publishPullRequestDraft({
          draftId,
          githubDraft: !options.ready,
          installationToken: options.installationToken
        }),
        null,
        2
      )
    );
  });

const secrets = program.command("secrets").description("Manage workspace-scoped secrets.");

secrets
  .command("list")
  .description("List secret names for the active workspace.")
  .action(async () => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.listSecrets(), null, 2));
  });

secrets
  .command("set")
  .argument("<name>", "Secret name")
  .requiredOption("--value <value>", "Secret value")
  .requiredOption("--approval-id <approvalId>", "Approved secrets.set approval id")
  .description("Create or update a workspace secret.")
  .action(async (name: string, options: { value: string; approvalId: string }) => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.setSecret({ name, value: options.value, approvalId: options.approvalId }), null, 2));
  });

secrets
  .command("use")
  .argument("<name>", "Secret name")
  .argument("<cmd>", "Command to run with the secret injected")
  .option("--env-name <envName>", "Environment variable name. Defaults to the secret name")
  .option("--cwd <cwd>", "Workspace-relative working directory")
  .option("--timeout-ms <timeoutMs>", "Command timeout in milliseconds")
  .option("--max-output-bytes <maxOutputBytes>", "Maximum captured output size in bytes")
  .option("--service <service>", "Workspace service container name")
  .description("Run a command with a workspace secret injected into the process environment.")
  .action(
    async (
      name: string,
      cmd: string,
      options: { envName?: string; cwd?: string; timeoutMs?: string; maxOutputBytes?: string; service?: string }
    ) => {
      const controller = createRuntimeController();
      console.log(
        JSON.stringify(
          await controller.useSecret({
            name,
            cmd,
            envName: options.envName,
            cwd: options.cwd,
            timeoutMs: options.timeoutMs ? Number(options.timeoutMs) : undefined,
            maxOutputBytes: options.maxOutputBytes ? Number(options.maxOutputBytes) : undefined,
            service: options.service
          }),
          null,
          2
        )
      );
    }
  );

program
  .command("serve")
  .description("Start HTTP transport.")
  .option("--http", "Start Streamable HTTP transport")
  .option("--host <host>", "Bind host")
  .option("--port <port>", "Bind port")
  .option("--token <token>", "Bearer token for HTTP requests")
  .option("--oauth", "Enable OAuth 2.1-compatible remote auth")
  .option("--auth <mode>", "OAuth mode: local or central", "local")
  .option("--public-url <url>", "Public base URL used in OAuth metadata")
  .option("--issuer <url>", "OAuth issuer URL. Defaults to --public-url")
  .option("--jwks-uri <url>", "OAuth JWKS URL for central mode. Defaults to <issuer>/oauth/jwks")
  .option("--resource <url>", "OAuth protected resource/audience. Defaults to <public-url>/mcp")
  .option("--bootstrap-secret <secret>", "Setup secret required on the OAuth interaction page")
  .option("--runtime-log-level <level>", "Runtime log level: error, warn, info, debug, verbose")
  .action(async (options: { http?: boolean; host?: string; port?: string; token?: string; oauth?: boolean; auth?: string; publicUrl?: string; issuer?: string; jwksUri?: string; resource?: string; bootstrapSecret?: string; runtimeLogLevel?: string }) => {
    if (!options.http) {
      throw new Error("Use --http to start the Streamable HTTP transport.");
    }
    if (options.host) process.env.VYNODEA_HTTP_HOST = options.host;
    if (options.port) process.env.VYNODEA_HTTP_PORT = options.port;
    if (options.token) process.env.VYNODEA_HTTP_TOKEN = options.token;
    if (options.oauth) process.env.VYNODEA_OAUTH_ENABLED = "true";
    if (options.auth) process.env.VYNODEA_OAUTH_MODE = options.auth;
    if (options.publicUrl) process.env.VYNODEA_PUBLIC_URL = options.publicUrl;
    if (options.issuer) process.env.VYNODEA_OAUTH_ISSUER = options.issuer;
    if (options.jwksUri) process.env.VYNODEA_OAUTH_JWKS_URI = options.jwksUri;
    if (options.resource) process.env.VYNODEA_MCP_RESOURCE = options.resource;
    if (options.bootstrapSecret) process.env.VYNODEA_OAUTH_BOOTSTRAP_SECRET = options.bootstrapSecret;
    if (options.runtimeLogLevel) process.env.VYNODEA_LOG_LEVEL = options.runtimeLogLevel;
    const handle = await runHttpMcpServer();
    console.log(`MCP Streamable HTTP listening at ${handle.url}`);
    console.log(`Runtime log: ${loadConfig().runtimeLogPath}`);
    if (options.oauth) {
      const publicUrl = (process.env.VYNODEA_PUBLIC_URL ?? handle.url.replace(/\/mcp$/, "")).replace(/\/$/, "");
      console.log(`OAuth metadata: ${publicUrl}/.well-known/oauth-protected-resource`);
      console.log(`OAuth DCR endpoint: ${publicUrl}/oauth/register`);
    }
    await new Promise<void>((resolve) => {
      const shutdown = () => {
        void handle.close().finally(resolve);
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
  });

program.parseAsync().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exit(1);
});

async function checkCommand(command: string, args: string[], label: string): Promise<{ level: "ok" | "warn" | "fail"; label: string; detail?: string }> {
  const result = await execa(command, args, { reject: false, timeout: 10_000 });
  return {
    level: result.exitCode === 0 ? "ok" : "fail",
    label,
    detail: result.exitCode === 0 ? (result.stdout || result.stderr).trim() : (result.stderr || result.shortMessage || "command failed").trim()
  };
}

async function checkRemote(remote: string): Promise<Array<{ level: "ok" | "warn" | "fail"; label: string; detail?: string }>> {
  const mcpUrl = normalizeMcpUrl(remote);
  const origin = new URL(mcpUrl);
  const checks: Array<{ level: "ok" | "warn" | "fail"; label: string; detail?: string }> = [];

  const health = await fetchCheck(new URL("/health", origin), "Remote health endpoint");
  checks.push(health);

  const protectedResourceUrl = new URL("/.well-known/oauth-protected-resource", origin);
  const protectedResource = await fetchJsonCheck(protectedResourceUrl, "Protected resource metadata");
  checks.push(protectedResource.check);

  const issuer = protectedResource.body?.authorization_servers?.[0];
  if (typeof issuer === "string") {
    const metadata = await fetchJsonCheck(new URL("/.well-known/oauth-authorization-server", issuer), "Authorization server metadata");
    checks.push(metadata.check);
    checks.push({
      level: metadata.body?.authorization_endpoint && metadata.body?.token_endpoint ? "ok" : "fail",
      label: "OAuth endpoints",
      detail: metadata.body?.token_endpoint ? "authorization and token endpoints advertised" : "missing authorization or token endpoint"
    });
    checks.push({
      level: metadata.body?.registration_endpoint ? "ok" : "fail",
      label: "Dynamic client registration",
      detail: metadata.body?.registration_endpoint ?? "registration endpoint not advertised"
    });
  } else {
    checks.push({ level: "fail", label: "Authorization server metadata", detail: "protected resource metadata has no authorization_servers entry" });
  }

  const unauthorized = await fetch(mcpUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}"
  }).catch((error: unknown) => error);
  if (unauthorized instanceof Response) {
    checks.push({
      level: unauthorized.status === 401 && /Bearer/i.test(unauthorized.headers.get("www-authenticate") ?? "") ? "ok" : "fail",
      label: "MCP auth challenge",
      detail: `HTTP ${unauthorized.status}${unauthorized.headers.get("www-authenticate") ? ` ${unauthorized.headers.get("www-authenticate")}` : ""}`
    });
  } else {
    checks.push({ level: "fail", label: "MCP auth challenge", detail: unauthorized instanceof Error ? unauthorized.message : String(unauthorized) });
  }

  return checks;
}

function normalizeMcpUrl(value: string): string {
  const url = new URL(value);
  if (url.pathname === "/" || url.pathname === "") url.pathname = "/mcp";
  return url.href;
}

async function fetchCheck(url: URL, label: string): Promise<{ level: "ok" | "warn" | "fail"; label: string; detail?: string }> {
  try {
    const response = await fetch(url);
    return { level: response.ok ? "ok" : "fail", label, detail: `HTTP ${response.status}` };
  } catch (error) {
    return { level: "fail", label, detail: error instanceof Error ? error.message : String(error) };
  }
}

async function fetchJsonCheck(url: URL, label: string): Promise<{ check: { level: "ok" | "warn" | "fail"; label: string; detail?: string }; body?: any }> {
  try {
    const response = await fetch(url);
    if (!response.ok) return { check: { level: "fail", label, detail: `HTTP ${response.status}` } };
    const body = await response.json();
    return { check: { level: "ok", label, detail: url.href }, body };
  } catch (error) {
    return { check: { level: "fail", label, detail: error instanceof Error ? error.message : String(error) } };
  }
}

async function checkWritable(dir: string, label: string): Promise<{ level: "ok" | "warn" | "fail"; label: string; detail?: string }> {
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.access(dir, fsConstants.W_OK);
    return { level: "ok", label, detail: dir };
  } catch (error) {
    return { level: "fail", label, detail: error instanceof Error ? error.message : String(error) };
  }
}

async function checkPort(port: number, label: string): Promise<{ level: "ok" | "warn" | "fail"; label: string; detail?: string }> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", (error) => resolve({ level: "fail", label, detail: error.message }));
    server.once("listening", () => {
      server.close(() => resolve({ level: "ok", label, detail: "available" }));
    });
    server.listen(port, "127.0.0.1");
  });
}

async function checkPlaywrightChromium(): Promise<{ level: "ok" | "warn" | "fail"; label: string; detail?: string }> {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const result = await execa(
    "node",
    [
      "-e",
      "import('playwright').then(async ({ chromium }) => { const browser = await chromium.launch({ headless: true }); await browser.close(); console.log('chromium launch ok'); })"
    ],
    {
      cwd: path.join(repoRoot, "apps/server"),
      reject: false,
      timeout: 15_000
    }
  );
  if (result.exitCode === 0) return { level: "ok", label: "Playwright Chromium", detail: result.stdout.trim() };
  return {
    level: "warn",
    label: "Playwright Chromium",
    detail: "browser tools need: pnpm --filter @vynodea/server exec playwright install chromium"
  };
}

async function checkDockerSecurity(requireRootlessDocker: boolean): Promise<{ level: "ok" | "warn" | "fail"; label: string; detail?: string }> {
  const result = await execa("docker", ["info", "--format", "{{json .}}"], { reject: false, timeout: 10_000 });
  if (result.exitCode !== 0) {
    return { level: "fail", label: "Docker security profile", detail: (result.stderr || result.shortMessage || "docker info failed").trim() };
  }
  try {
    const info = JSON.parse(result.stdout) as { SecurityOptions?: string[]; Rootless?: boolean };
    const rootless = Boolean(info.Rootless);
    const security = info.SecurityOptions ?? [];
    const seccomp = security.some((item) => item.includes("seccomp"));
    const apparmor = security.some((item) => item.includes("apparmor"));
    const detail = `rootless=${rootless ? "yes" : "no"}, seccomp=${seccomp ? "yes" : "no"}, apparmor=${apparmor ? "yes" : "no"}`;
    if (requireRootlessDocker && !rootless) {
      return { level: "fail", label: "Docker security profile", detail };
    }
    if (!rootless) {
      return { level: "warn", label: "Docker security profile", detail };
    }
    return { level: "ok", label: "Docker security profile", detail };
  } catch (error) {
    return { level: "fail", label: "Docker security profile", detail: error instanceof Error ? error.message : String(error) };
  }
}

function redactProfile(profile: Awaited<ReturnType<typeof loadConnectionProfile>>): Record<string, unknown> {
  return {
    ...profile,
    accessToken: profile.accessToken ? "<redacted>" : undefined,
    refreshToken: profile.refreshToken ? "<redacted>" : undefined,
    clientSecret: profile.clientSecret ? "<redacted>" : undefined
  };
}
