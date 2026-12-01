// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import path from "node:path";
import type { Service, Workspace } from "@vynodea/shared";
import { z } from "zod";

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

const templateServiceMetadataSchema = z.object({
  name: z.string(),
  role: z.enum(["dev", "database", "cache", "worker", "preview"]),
  image: z.string().optional(),
  containerPort: z.number().optional(),
  env: z.record(z.string(), z.string()).optional(),
  volumePath: z.string().optional(),
  volumeName: z.string().optional(),
  command: z.array(z.string()).optional(),
  autoStart: z.boolean().optional()
});

const templateMetadataSchema = z.object({
  name: z.string(),
  title: z.string().optional(),
  packageManager: z.string().optional(),
  defaultPort: z.number().optional(),
  postCreate: z.array(z.string()).optional(),
  startCommand: z.string().optional(),
  testCommand: z.string().optional(),
  services: z.array(z.union([z.string(), templateServiceMetadataSchema])).optional()
});

export async function writeWorkspaceTemplateMetadata(workspace: Workspace, metadata: TemplateMetadata): Promise<void> {
  const target = templateMetadataPath(workspace.rootPath);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
}

export async function readWorkspaceTemplateMetadata(workspace: Workspace): Promise<TemplateMetadata | undefined> {
  const target = templateMetadataPath(workspace.rootPath);
  try {
    return parseTemplateMetadata(await fs.readFile(target, "utf8"));
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

export function parseTemplateMetadata(raw: string): TemplateMetadata {
  return templateMetadataSchema.parse(JSON.parse(raw));
}

export function normalizeTemplateServices(metadata?: TemplateMetadata): TemplateServiceMetadata[] {
  return (metadata?.services ?? ["dev"]).map((service) => normalizeService(service));
}

export function serviceContainerName(workspace: Workspace, serviceName: string): string {
  return serviceName === "dev" ? workspace.containerName ?? `vynodea_${workspace.id}_dev` : `vynodea_${workspace.id}_${serviceName}`;
}

export function templateMetadataPath(rootPath: string): string {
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

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && Reflect.get(error, "code") === code;
}
