import { z } from "zod";

export const WireMoneySchema = z.strictObject({
  amountMinor: z.number().int().safe(),
  currency: z.literal("INR")
});

export type WireMoneyDto = z.infer<typeof WireMoneySchema>;

export const WireWeightBreakdownSchema = z
  .strictObject({
    grossMg: z.number().int().positive().safe(),
    lessMg: z.number().int().nonnegative().safe(),
    netMg: z.number().int().positive().safe()
  })
  .refine((w) => w.netMg === w.grossMg - w.lessMg, {
    message: "netMg must equal grossMg - lessMg"
  });

export type WireWeightBreakdownDto = z.infer<typeof WireWeightBreakdownSchema>;

export const SilverPuritySchema = z.enum(["925", "990", "999"]);

export type SilverPurityDto = z.infer<typeof SilverPuritySchema>;
