import type { ChannelKind, StaffRoleDto, SurfaceKind } from "@silver/api-contracts";

export interface WorkerBindings
  extends Omit<
    Env,
    | "ENVIRONMENT"
    | "DOCS_ENABLED"
    | "CORS_ALLOWED_ORIGINS"
    | "DEFAULT_SYSTEM_FLAGS_JSON"
    | "KEYRING_JSON"
    | "STOREFRONT_REVALIDATE_SECRET"
  > {
  ENVIRONMENT: "development" | "test" | "staging" | "production";
  DOCS_ENABLED: "true" | "false";
  CORS_ALLOWED_ORIGINS: string;
  DEFAULT_SYSTEM_FLAGS_JSON?: string;
  KEYRING_JSON?: string;
  STOREFRONT_REVALIDATE_SECRET?: string;
  STOREFRONT_REVALIDATE_URL?: string;
  METALPRICE_API_KEY?: string;
  RATE_SYNC_MIN_INTERVAL_MS?: string;
  R2_ACCOUNT_ID?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  R2_MEDIA_BUCKET_NAME?: string;
  MAX_COD_ORDER_PAISE?: string;
  CASHFREE_APP_ID?: string;
  CASHFREE_SECRET_KEY?: string;
  CASHFREE_WEBHOOK_SECRET?: string;
  CASHFREE_ENV?: "sandbox" | "production";
  RESEND_API_KEY?: string;
  RESEND_FROM_EMAIL?: string;
  INDIA_NOTIFY_API_URL?: string;
  INDIA_NOTIFY_API_KEY?: string;
  INDIA_DLT_ENTITY_ID?: string;
  BVC_API_URL?: string;
  BVC_API_KEY?: string;
  SEQUEL_API_URL?: string;
  SEQUEL_API_KEY?: string;
  BLUEDART_API_URL?: string;
  BLUEDART_API_KEY?: string;
  SHIPPING_WEBHOOK_SECRET?: string;
}

export interface AuthenticatedCustomerContext {
  readonly customerId: string;
  readonly tokenJti: string;
}

export interface AuthenticatedStaffContext {
  readonly staffId: string;
  readonly role: StaffRoleDto;
  readonly assignedStoreId: string | null;
  readonly tokenJti: string;
}

export interface AuthenticatedTerminalContext {
  readonly terminalId: string;
  readonly storeId: string;
  readonly terminalCode: string;
  readonly fingerprintHash: string;
  readonly tokenJti: string;
}

export interface AppVariables {
  requestId: string;
  requestStartMs: number;
  surface: SurfaceKind;
  channel: ChannelKind | null;
  storeId: string | null;
  terminalId: string | null;
  shiftId: string | null;
  d1CoreRowsRead: number;
  d1CoreRowsWritten: number;
  cacheStatus: "HIT" | "MISS" | "STALE" | "BYPASS";
  authCustomer?: AuthenticatedCustomerContext;
  authStaff?: AuthenticatedStaffContext;
  authTerminal?: AuthenticatedTerminalContext;
}

export interface AppEnv {
  Bindings: WorkerBindings;
  Variables: AppVariables;
}
