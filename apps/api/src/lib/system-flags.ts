import { SystemFlagsViewSchema, type SystemFlagsView } from "@silver/api-contracts";
import type { WorkerBindings } from "../bindings";
import { AppError } from "./errors";

const SAFE_DEFAULT_FLAGS: SystemFlagsView = {
  checkoutEnabled: true,
  codGlobalEnabled: true,
  maintenanceMode: false,
  maintenanceBanner: null
};

export function resolveSystemFlags(env: WorkerBindings): SystemFlagsView {
  if (!env.DEFAULT_SYSTEM_FLAGS_JSON) {
    return SAFE_DEFAULT_FLAGS;
  }
  try {
    const parsed: unknown = JSON.parse(env.DEFAULT_SYSTEM_FLAGS_JSON);
    const result = SystemFlagsViewSchema.safeParse(parsed);
    return result.success ? result.data : SAFE_DEFAULT_FLAGS;
  } catch {
    return SAFE_DEFAULT_FLAGS;
  }
}

export function assertNotInMaintenance(flags: SystemFlagsView): void {
  if (flags.maintenanceMode) {
    throw new AppError(
      503,
      "SERVICE_UNAVAILABLE",
      flags.maintenanceBanner ?? "Platform is undergoing scheduled maintenance"
    );
  }
}

export function assertCheckoutEnabled(flags: SystemFlagsView): void {
  assertNotInMaintenance(flags);
  if (!flags.checkoutEnabled) {
    throw new AppError(
      503,
      "SERVICE_UNAVAILABLE",
      "Checkout is temporarily paused for system maintenance"
    );
  }
}
