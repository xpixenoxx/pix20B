export type CurrencyCode = "INR";

export interface WireMoney {
  readonly amountMinor: number;
  readonly currency: CurrencyCode;
}

export interface Money {
  readonly amountMinor: number;
  readonly currency: CurrencyCode;
}

export function assertSafePaise(value: number, label = "amountMinor"): void {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${label} must be a safe integer in paise (received ${String(value)})`);
  }
}

export function createInrMoney(amountMinor: number): Money {
  assertSafePaise(amountMinor);
  return { amountMinor, currency: "INR" };
}

export function fromWireMoney(wire: WireMoney): Money {
  assertSafePaise(wire.amountMinor, "wire.amountMinor");
  if (wire.currency !== "INR") {
    throw new RangeError(`Unsupported currency: ${String(wire.currency)}`);
  }
  return { amountMinor: wire.amountMinor, currency: "INR" };
}

export function toWireMoney(money: Money): WireMoney {
  assertSafePaise(money.amountMinor, "money.amountMinor");
  return { amountMinor: money.amountMinor, currency: money.currency };
}

export function addMoney(a: Money, b: Money): Money {
  if (a.currency !== b.currency) {
    throw new RangeError("Cannot add different currencies");
  }
  return createInrMoney(a.amountMinor + b.amountMinor);
}

export function subtractMoney(a: Money, b: Money): Money {
  if (a.currency !== b.currency) {
    throw new RangeError("Cannot subtract different currencies");
  }
  return createInrMoney(a.amountMinor - b.amountMinor);
}

/**
 * Formats integer paise to canonical decimal rupee string (e.g. 452050 -> "4520.50")
 * using pure integer math (zero IEEE-754 float division).
 */
export function formatPaiseToRupeeString(amountMinor: number): string {
  assertSafePaise(amountMinor);
  const sign = amountMinor < 0 ? "-" : "";
  const abs = Math.abs(amountMinor);
  const rupees = Math.trunc(abs / 100);
  const paise = abs % 100;
  return `${sign}${String(rupees)}.${String(paise).padStart(2, "0")}`;
}
