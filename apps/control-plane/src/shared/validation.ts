// SPDX-License-Identifier: Apache-2.0
import { z } from "zod/v4";

export const createRuntimeRequestSchema = z
  .object({
    slug: z.string().trim().min(1),
    localService: z.string().trim().min(1).optional()
  })
  .strict();

export type CreateRuntimeRequest = z.infer<typeof createRuntimeRequestSchema>;
