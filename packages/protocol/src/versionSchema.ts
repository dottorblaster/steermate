import { z } from "zod";

export const ProtocolVersionSchema = z
  .object({
    major: z.number().int().nonnegative().max(255),
    minor: z.number().int().nonnegative().max(255),
  })
  .strict();
