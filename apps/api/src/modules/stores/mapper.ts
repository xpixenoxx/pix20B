import {
  StoreAddressSchema,
  type PosTerminalIdentityResponse,
  type StoreAddress,
  type StoreDto
} from "@silver/api-contracts";
import type { PosTerminalRow, StoreRow } from "./repository";

const FALLBACK_ADDRESS: StoreAddress = {
  line1: "Address unavailable",
  city: "Unknown",
  state: "Unknown"
};

function parseStoreAddress(rawJson: string): StoreAddress {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    const result = StoreAddressSchema.safeParse(parsed);
    return result.success ? result.data : FALLBACK_ADDRESS;
  } catch {
    return FALLBACK_ADDRESS;
  }
}

export function mapStoreDto(row: StoreRow): StoreDto {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    gstin: row.gstin,
    stateCode: row.stateCode,
    pincode: row.pincode,
    address: parseStoreAddress(row.addressJson),
    isOnlineWarehouse: row.isOnlineWarehouse === 1,
    isPosEnabled: row.isPosEnabled === 1,
    isActive: row.isActive === 1
  };
}

export function mapTerminalIdentity(
  row: PosTerminalRow
): PosTerminalIdentityResponse {
  return {
    terminalId: row.id,
    storeId: row.storeId,
    terminalCode: row.terminalCode,
    status: row.status
  };
}
