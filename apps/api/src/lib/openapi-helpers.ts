import { WireApiErrorSchema } from "@silver/api-contracts";
import type { z } from "zod";

const errorContent = { "application/json": { schema: WireApiErrorSchema } };

export function jsonBody<T extends z.ZodTypeAny>(schema: T) {
  return {
    required: true as const,
    content: { "application/json": { schema } }
  };
}

export function jsonRes<T extends z.ZodTypeAny>(
  schema: T,
  description = "OK"
) {
  return {
    description,
    content: { "application/json": { schema } }
  };
}

export function errRes(description = "Error") {
  return {
    description,
    content: errorContent
  };
}
