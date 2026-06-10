// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import path from "node:path";
import type { Service, Workspace } from "@vynodea/shared";

export interface TemplateServiceMetadata {
  name: string;
  role: Service["role"];
  image?: string;
  containerPort?: number;
  env?: Record<string, string>;
  volumePath?: string;
  volumeName?: string;
  command?: string[];
  autoStart?: boolean;
}

export interface TemplateMetadata {
  name: string;
  title?: string;
  packageManager?: string;
  defaultPort?: number;
  postCreate?: string[];
  startCommand?: string;
  testCommand?: string;
  services?: Array<string | TemplateServiceMetadata>;
}

export async function writeWorkspaceTemplateMetadata(workspace: Workspace, metadata: TemplateMetadata): Promise<void> {
  const target = templateMetadataPath(workspace.rootPath);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
}

export async function readWorkspaceTemplateMetadata(workspace: Workspace): Promise<TemplateMetadata | undefined> {
  const target = templateMetadataPath(workspace.rootPath);
  try {
    return JSON.parse(await fs.readFile(target, "utf8")) as TemplateMetadata;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function normalizeTemplateServices(metadata?: TemplateMetadata): TemplateServiceMetadata[] {
  return (metadata?.services ?? ["dev"]).map((service) => normalizeService(service)).filter(Boolean) as TemplateServiceMetadata[];
}

export function serviceContainerName(workspace: Workspace, serviceName: string): string {
  return serviceName === "dev" ? workspace.containerName ?? `vynodea_${workspace.id}_dev` : `vynodea_${workspace.id}_${serviceName}`;
}

function templateMetadataPath(rootPath: string): string {
  return path.join(rootPath, ".runtime", "template.json");
}

function normalizeService(service: string | TemplateServiceMetadata): TemplateServiceMetadata {
  if (typeof service === "string") {
    if (service === "dev") {
      return {
        name: "dev",
        role: "dev",
        autoStart: true
      };
    }
    return {
      name: service,
      role: "worker",
      autoStart: true
    };
  }
  return {
    autoStart: true,
    ...service
  };
}
