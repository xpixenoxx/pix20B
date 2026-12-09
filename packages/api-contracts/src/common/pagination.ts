import { z } from "zod";

export const CursorPageQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(50).default(24),
  cursor: z.string().min(1).max(512).optional()
});

export type CursorPageQuery = z.infer<typeof CursorPageQuerySchema>;

export function createCursorPageResponseSchema<T extends z.ZodTypeAny>(
  itemSchema: T
) {
  return z.strictObject({
    items: z.array(itemSchema),
    nextCursor: z.string().nullable(),
    hasMore: z.boolean()
  });
}
