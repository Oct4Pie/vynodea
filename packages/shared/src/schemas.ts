import { z } from "zod";

export const workspaceNameSchema = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._ -]*$/, "Use letters, numbers, spaces, dots, underscores, or dashes.");

export const relativePathSchema = z.string().min(1).max(4096);

export const toolTextOutputSchema = z.object({
  text: z.string()
});

export const execRunSchema = z.object({
  cmd: z.string().min(1).max(4000),
  cwd: z.string().min(1).max(4096).default("."),
  timeoutMs: z.number().int().min(1000).max(300000).default(120000),
  maxOutputBytes: z.number().int().min(1024).max(2_000_000).default(200_000),
  service: z.string().min(1).max(80).optional(),
  approvalId: z.string().optional()
});

export const fsReadSchema = z.object({
  path: relativePathSchema,
  maxBytes: z.number().int().min(1).max(200_000).default(50_000)
});

export const fsWriteSchema = z.object({
  path: relativePathSchema,
  content: z.string().max(5_000_000)
});

export const fsPatchSchema = z.object({
  path: relativePathSchema,
  oldText: z.string().min(1),
  newText: z.string()
});
