import { z } from "zod/v4";

export const createRuntimeRequestSchema = z
  .object({
    slug: z.string().trim().min(1),
    localService: z.string().trim().min(1).optional(),
    userId: z.string().trim().min(1).optional()
  })
  .strict();

export type CreateRuntimeRequest = z.infer<typeof createRuntimeRequestSchema>;
