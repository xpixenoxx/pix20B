/**
 * Statutory Indian compliance thresholds & format validators.
 * Note: Runtime enforcement reads dynamic `compliance_config` in D1;
 * these constants serve only as statutory defaults & regex format guards.
 */
export const STATUTORY_DEFAULTS = {
  /** Section 269ST Income Tax Act: Cash receipts >= ₹2,00,000 prohibited */
  MAX_CASH_TENDER_PAISE: 19_999_999,
  /** Rule 114B Income Tax Rules: PAN mandatory on transactions >= ₹2,00,000 */
  PAN_THRESHOLD_PAISE: 20_000_000
} as const;

export const INDIAN_PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
export const INDIAN_GSTIN_REGEX =
  /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const INDIAN_PINCODE_REGEX = /^[1-9][0-9]{5}$/;

export function isValidPan(pan: string): boolean {
  return INDIAN_PAN_REGEX.test(pan);
}

export function isValidGstin(gstin: string): boolean {
  return INDIAN_GSTIN_REGEX.test(gstin);
}

export function isValidIndianPincode(pincode: string): boolean {
  return INDIAN_PINCODE_REGEX.test(pincode);
}
