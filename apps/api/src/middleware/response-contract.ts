import type { Context } from "hono";
import type { z } from "zod";
import type { AppEnv } from "../bindings";
import { AppError } from "../lib/errors";

/**
 * Validates outgoing response payloads against `@silver/api-contracts` in development and test
 * so Backend never drifts from the canonical Frontend wire contract. Zero overhead in production.
 */
export function validateResponseContract<TSchema extends z.ZodTypeAny>(
  c: Context<AppEnv>,
  schema: TSchema,
  payload: z.input<TSchema>
): z.output<TSchema> {
  if (c.env.ENVIRONMENT === "production") {
    return payload as z.output<TSchema>;
  }
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new AppError(
      500,
      "INTERNAL_ERROR",
      "Response contract validation failed"
    );
  }
  return parsed.data;
}
