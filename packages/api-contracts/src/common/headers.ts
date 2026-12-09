import { z } from "zod";

export const SurfaceHeaderSchema = z.enum(["storefront", "pos", "admin"]);
export type SurfaceKind = z.infer<typeof SurfaceHeaderSchema>;

export const ChannelHeaderSchema = z.enum(["online", "pos"]);
export type ChannelKind = z.infer<typeof ChannelHeaderSchema>;

export const REQUEST_HEADERS = {
  SURFACE: "x-surface",
  CHANNEL: "x-channel",
  STORE_ID: "x-store-id",
  TERMINAL_ID: "x-terminal-id",
  SHIFT_ID: "x-shift-id",
  REQUEST_ID: "x-request-id",
  IDEMPOTENCY_KEY: "idempotency-key"
} as const;
