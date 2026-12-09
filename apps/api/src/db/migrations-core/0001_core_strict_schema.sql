-- ============================================================================
-- DB_CORE: 0001_core_strict_schema.sql
-- 10-Year Cloudflare D1 Commerce Schema (100% SQLite STRICT Tables)
-- Money = INTEGER paise | Weight = INTEGER milligrams (mg) | Rates = INTEGER bps
-- ============================================================================

PRAGMA foreign_keys = ON;

-- 1. Effective-Dated Indian GST Schedules (Zero hardcoded tax % in code)
CREATE TABLE tax_rate_schedules (
  id TEXT PRIMARY KEY,
  hsn_code TEXT NOT NULL,
  supply_kind TEXT NOT NULL CHECK (supply_kind IN ('GOODS', 'JOB_WORK', 'SHIPPING')),
  cgst_bps INTEGER NOT NULL CHECK (cgst_bps >= 0 AND cgst_bps <= 5000),
  sgst_bps INTEGER NOT NULL CHECK (sgst_bps >= 0 AND sgst_bps <= 5000),
  igst_bps INTEGER NOT NULL CHECK (igst_bps >= 0 AND igst_bps <= 5000 AND igst_bps = cgst_bps + sgst_bps),
  effective_from_ms INTEGER NOT NULL,
  effective_until_ms INTEGER CHECK (effective_until_ms IS NULL OR effective_until_ms > effective_from_ms),
  description TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_tax_schedules_lookup
  ON tax_rate_schedules (hsn_code, supply_kind, effective_from_ms DESC);

-- 2. Dynamic Statutory & Bullion Circuit-Breaker Configuration
CREATE TABLE compliance_config (
  id TEXT PRIMARY KEY CHECK (id = 'india_default'),
  seller_legal_name TEXT NOT NULL,
  default_seller_gstin TEXT NOT NULL,
  default_seller_state_code TEXT NOT NULL,
  max_cash_tender_paise INTEGER NOT NULL CHECK (max_cash_tender_paise > 0),
  pan_threshold_paise INTEGER NOT NULL CHECK (pan_threshold_paise > 0),
  max_cod_order_paise INTEGER NOT NULL CHECK (max_cod_order_paise >= 0),
  silver_hallmark_policy TEXT NOT NULL CHECK (
    silver_hallmark_policy IN ('OPTIONAL', 'MANDATORY_ABOVE_WEIGHT_MG', 'MANDATORY_ALL_925')
  ),
  hallmark_mandatory_weight_mg INTEGER NOT NULL CHECK (hallmark_mandatory_weight_mg >= 0),
  india_duty_bps INTEGER NOT NULL CHECK (india_duty_bps >= 0 AND india_duty_bps <= 5000),
  local_bullion_spread_bps INTEGER NOT NULL CHECK (
    local_bullion_spread_bps >= -1000 AND local_bullion_spread_bps <= 5000
  ),
  min_cost_floor_999_paise_per_gram INTEGER NOT NULL CHECK (min_cost_floor_999_paise_per_gram > 0),
  max_step_change_bps INTEGER NOT NULL CHECK (max_step_change_bps > 0 AND max_step_change_bps <= 2000),
  max_feed_divergence_bps INTEGER NOT NULL CHECK (max_feed_divergence_bps > 0 AND max_feed_divergence_bps <= 2000),
  rate_snapshot_ttl_ms INTEGER NOT NULL CHECK (rate_snapshot_ttl_ms >= 60000),
  updated_at_ms INTEGER NOT NULL
) STRICT;

-- 3. Indian Bullion Silver Rate Snapshots (999 / 990 / 925 integer paise/gram)
CREATE TABLE metal_rate_snapshots (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL CHECK (source IN ('METALPRICE_API', 'SECONDARY_SPOT', 'ADMIN_IBJA_LOCK', 'SEED')),
  spot_xag_inr_paise_per_troy_oz INTEGER NOT NULL CHECK (spot_xag_inr_paise_per_troy_oz > 0),
  applied_duty_bps INTEGER NOT NULL CHECK (applied_duty_bps >= 0),
  applied_spread_bps INTEGER NOT NULL,
  silver_999_paise_per_gram INTEGER NOT NULL CHECK (silver_999_paise_per_gram > 0),
  silver_990_paise_per_gram INTEGER NOT NULL CHECK (silver_990_paise_per_gram > 0),
  silver_925_paise_per_gram INTEGER NOT NULL CHECK (silver_925_paise_per_gram > 0),
  is_manual_lock INTEGER NOT NULL DEFAULT 0 CHECK (is_manual_lock IN (0, 1)),
  locked_by_staff_id TEXT,
  effective_from_ms INTEGER NOT NULL,
  valid_until_ms INTEGER NOT NULL CHECK (valid_until_ms > effective_from_ms),
  created_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_metal_rates_effective
  ON metal_rate_snapshots (effective_from_ms DESC, id DESC);

-- 4. Physical Stores & Fulfilment Warehouses
CREATE TABLE stores (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  gstin TEXT NOT NULL,
  state_code TEXT NOT NULL,
  pincode TEXT NOT NULL CHECK (length(pincode) = 6),
  address_json TEXT NOT NULL,
  is_online_warehouse INTEGER NOT NULL DEFAULT 0 CHECK (is_online_warehouse IN (0, 1)),
  is_pos_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_pos_enabled IN (0, 1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
) STRICT;

-- 5. Staff RBAC Accounts
CREATE TABLE staff_users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (
    role IN ('OWNER', 'ADMIN', 'CATALOGUE_MANAGER', 'STORE_MANAGER', 'CASHIER', 'DISPATCH_STAFF', 'AUDITOR')
  ),
  password_hash TEXT NOT NULL,
  assigned_store_id TEXT REFERENCES stores(id),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  last_step_up_auth_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
) STRICT;

-- 6. Rotating Refresh-Token Sessions (Reuse Detection Family Graph)
CREATE TABLE auth_refresh_sessions (
  id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('CUSTOMER', 'STAFF')),
  actor_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  replaced_by_id TEXT,
  is_revoked INTEGER NOT NULL DEFAULT 0 CHECK (is_revoked IN (0, 1)),
  revoked_reason TEXT,
  expires_at_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_refresh_sessions_family
  ON auth_refresh_sessions (family_id);

CREATE INDEX idx_refresh_sessions_actor
  ON auth_refresh_sessions (actor_type, actor_id);

-- 7. Paired POS Terminals & Store Shifts
CREATE TABLE pos_terminals (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id),
  terminal_code TEXT NOT NULL,
  fingerprint_hash TEXT,
  pairing_code_hash TEXT,
  pairing_expires_at_ms INTEGER,
  status TEXT NOT NULL CHECK (status IN ('PENDING_PAIRING', 'ACTIVE', 'RETIRED')),
  paired_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL
) STRICT;

CREATE UNIQUE INDEX idx_pos_terminals_store_code
  ON pos_terminals (store_id, terminal_code);

CREATE TABLE pos_shifts (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id),
  terminal_id TEXT NOT NULL REFERENCES pos_terminals(id),
  opened_by_staff_id TEXT NOT NULL REFERENCES staff_users(id),
  closed_by_staff_id TEXT REFERENCES staff_users(id),
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'CLOSED')),
  opening_float_paise INTEGER NOT NULL CHECK (opening_float_paise >= 0),
  expected_closing_cash_paise INTEGER NOT NULL CHECK (expected_closing_cash_paise >= 0),
  counted_closing_cash_paise INTEGER CHECK (
    counted_closing_cash_paise IS NULL OR counted_closing_cash_paise >= 0
  ),
  variance_paise INTEGER,
  notes TEXT,
  opened_at_ms INTEGER NOT NULL,
  closed_at_ms INTEGER
) STRICT;

CREATE INDEX idx_pos_shifts_terminal_status
  ON pos_shifts (terminal_id, status, opened_at_ms DESC);

CREATE TABLE cash_drawer_movements (
  id TEXT PRIMARY KEY,
  shift_id TEXT NOT NULL REFERENCES pos_shifts(id),
  store_id TEXT NOT NULL REFERENCES stores(id),
  kind TEXT NOT NULL CHECK (
    kind IN ('OPENING_FLOAT', 'CASH_SALE', 'CASH_REFUND', 'PAID_IN', 'PAID_OUT', 'CLOSING_COUNT')
  ),
  amount_paise INTEGER NOT NULL,
  reference_id TEXT,
  staff_id TEXT NOT NULL REFERENCES staff_users(id),
  created_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_cash_movements_shift
  ON cash_drawer_movements (shift_id, created_at_ms ASC);

-- 8. Catalogue Categories, Collections, Products, Variants & Media
CREATE TABLE categories (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  parent_id TEXT REFERENCES categories(id),
  default_hsn_code TEXT NOT NULL DEFAULT '711311',
  return_window_days INTEGER NOT NULL DEFAULT 7 CHECK (return_window_days >= 0 AND return_window_days <= 30),
  is_returnable INTEGER NOT NULL DEFAULT 1 CHECK (is_returnable IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_categories_active_sort
  ON categories (is_active, sort_order ASC, id ASC);

CREATE TABLE collections (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT,
  hero_media_r2_key TEXT,
  hero_blur_data_url TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_collections_active_sort
  ON collections (is_active, sort_order ASC, id ASC);

CREATE TABLE products (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  subtitle TEXT,
  description TEXT NOT NULL,
  category_id TEXT NOT NULL REFERENCES categories(id),
  primary_collection_id TEXT REFERENCES collections(id),
  hsn_code TEXT NOT NULL DEFAULT '711311',
  purity TEXT NOT NULL CHECK (purity IN ('925', '990', '999')),
  inventory_mode TEXT NOT NULL CHECK (inventory_mode IN ('TAGGED_PIECE', 'SKU_QUANTITY')),
  making_charge_mode TEXT NOT NULL CHECK (
    making_charge_mode IN ('PER_GRAM_PAISE', 'FLAT_PAISE', 'PERCENT_BPS')
  ),
  making_charge_value INTEGER NOT NULL CHECK (making_charge_value >= 0),
  stone_charge_paise INTEGER NOT NULL DEFAULT 0 CHECK (stone_charge_paise >= 0),
  reference_gross_weight_mg INTEGER NOT NULL CHECK (reference_gross_weight_mg > 0),
  reference_less_weight_mg INTEGER NOT NULL DEFAULT 0 CHECK (reference_less_weight_mg >= 0),
  reference_net_weight_mg INTEGER NOT NULL CHECK (
    reference_net_weight_mg > 0
    AND reference_net_weight_mg = reference_gross_weight_mg - reference_less_weight_mg
  ),
  custom_attributes_json TEXT NOT NULL DEFAULT '{}',
  card_summary_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('DRAFT', 'ACTIVE', 'ARCHIVED')),
  published_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_products_status_published_keyset
  ON products (status, published_at_ms DESC, id DESC);

CREATE INDEX idx_products_category_status_keyset
  ON products (category_id, status, published_at_ms DESC, id DESC);

CREATE INDEX idx_products_collection_status_keyset
  ON products (primary_collection_id, status, published_at_ms DESC, id DESC);

CREATE INDEX idx_products_purity_status_keyset
  ON products (purity, status, published_at_ms DESC, id DESC);

CREATE TABLE product_variants (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id),
  sku_code TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  size_label TEXT,
  gross_weight_mg INTEGER NOT NULL CHECK (gross_weight_mg > 0),
  less_weight_mg INTEGER NOT NULL DEFAULT 0 CHECK (less_weight_mg >= 0),
  net_weight_mg INTEGER NOT NULL CHECK (
    net_weight_mg > 0 AND net_weight_mg = gross_weight_mg - less_weight_mg
  ),
  making_charge_override_paise INTEGER CHECK (
    making_charge_override_paise IS NULL OR making_charge_override_paise >= 0
  ),
  stone_charge_paise INTEGER NOT NULL DEFAULT 0 CHECK (stone_charge_paise >= 0),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_variants_product_sort
  ON product_variants (product_id, is_active, sort_order ASC, id ASC);

CREATE TABLE product_media (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id),
  variant_id TEXT REFERENCES product_variants(id),
  r2_key_400w TEXT NOT NULL,
  r2_key_800w TEXT NOT NULL,
  r2_key_1800w TEXT NOT NULL,
  mime_type TEXT NOT NULL CHECK (
    mime_type IN ('image/webp', 'image/avif', 'image/jpeg', 'video/mp4')
  ),
  alt_text TEXT NOT NULL,
  blur_data_url TEXT NOT NULL,
  width_px INTEGER NOT NULL CHECK (width_px > 0),
  height_px INTEGER NOT NULL CHECK (height_px > 0),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_product_media_product
  ON product_media (product_id, sort_order ASC);

-- 9. Inventory Balances, Barcoded Physical Silver Pieces & BIS Hallmarks
CREATE TABLE inventory_balances (
  id TEXT PRIMARY KEY,
  variant_id TEXT NOT NULL REFERENCES product_variants(id),
  store_id TEXT NOT NULL REFERENCES stores(id),
  available_qty INTEGER NOT NULL DEFAULT 0 CHECK (available_qty >= 0),
  reserved_qty INTEGER NOT NULL DEFAULT 0 CHECK (reserved_qty >= 0),
  quarantine_qty INTEGER NOT NULL DEFAULT 0 CHECK (quarantine_qty >= 0),
  updated_at_ms INTEGER NOT NULL
) STRICT;

CREATE UNIQUE INDEX idx_inventory_variant_store
  ON inventory_balances (variant_id, store_id);

CREATE TABLE pieces (
  id TEXT PRIMARY KEY,
  barcode_tag TEXT NOT NULL UNIQUE,
  product_id TEXT NOT NULL REFERENCES products(id),
  variant_id TEXT NOT NULL REFERENCES product_variants(id),
  store_id TEXT NOT NULL REFERENCES stores(id),
  purity TEXT NOT NULL CHECK (purity IN ('925', '990', '999')),
  gross_weight_mg INTEGER NOT NULL CHECK (gross_weight_mg > 0),
  less_weight_mg INTEGER NOT NULL DEFAULT 0 CHECK (less_weight_mg >= 0),
  net_weight_mg INTEGER NOT NULL CHECK (
    net_weight_mg > 0 AND net_weight_mg = gross_weight_mg - less_weight_mg
  ),
  supplier_cost_paise INTEGER NOT NULL DEFAULT 0 CHECK (supplier_cost_paise >= 0),
  warehouse_bin_code TEXT,
  status TEXT NOT NULL CHECK (
    status IN ('available', 'reserved', 'sold', 'returned_quarantine', 'written_off')
  ),
  reservation_id TEXT,
  reserved_until_ms INTEGER,
  sold_order_id TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_pieces_variant_status_store
  ON pieces (variant_id, status, store_id, id ASC);

CREATE INDEX idx_pieces_reservation
  ON pieces (reservation_id);

CREATE TABLE hallmark_records (
  id TEXT PRIMARY KEY,
  piece_id TEXT NOT NULL UNIQUE REFERENCES pieces(id),
  huid_code TEXT NOT NULL UNIQUE,
  bis_assay_centre_name TEXT NOT NULL,
  bis_licence_no TEXT NOT NULL,
  certified_purity TEXT NOT NULL CHECK (certified_purity IN ('925', '990', '999')),
  certificate_r2_key TEXT,
  hallmarked_at_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL
) STRICT;

-- 10. Local 19k+ Indian PIN Master, Promotions & Headless CMS Content
CREATE TABLE serviceable_pincodes (
  pincode TEXT PRIMARY KEY CHECK (length(pincode) = 6),
  city TEXT NOT NULL,
  district TEXT NOT NULL,
  state_code TEXT NOT NULL,
  state_name TEXT NOT NULL,
  is_serviceable INTEGER NOT NULL DEFAULT 1 CHECK (is_serviceable IN (0, 1)),
  bvc_supported INTEGER NOT NULL DEFAULT 1 CHECK (bvc_supported IN (0, 1)),
  sequel_supported INTEGER NOT NULL DEFAULT 0 CHECK (sequel_supported IN (0, 1)),
  express_supported INTEGER NOT NULL DEFAULT 1 CHECK (express_supported IN (0, 1)),
  cod_allowed INTEGER NOT NULL DEFAULT 1 CHECK (cod_allowed IN (0, 1)),
  is_high_rto INTEGER NOT NULL DEFAULT 0 CHECK (is_high_rto IN (0, 1)),
  eta_min_days INTEGER NOT NULL CHECK (eta_min_days >= 1 AND eta_min_days <= 21),
  eta_max_days INTEGER NOT NULL CHECK (eta_max_days >= eta_min_days AND eta_max_days <= 30),
  updated_at_ms INTEGER NOT NULL
) STRICT;

CREATE TABLE promotions (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  discount_kind TEXT NOT NULL CHECK (
    discount_kind IN ('FLAT_PAISE', 'PERCENT_BPS', 'MAKING_CHARGE_PERCENT_BPS')
  ),
  discount_value INTEGER NOT NULL CHECK (discount_value > 0),
  min_order_paise INTEGER NOT NULL DEFAULT 0 CHECK (min_order_paise >= 0),
  max_discount_paise INTEGER CHECK (max_discount_paise IS NULL OR max_discount_paise > 0),
  usage_limit_total INTEGER CHECK (usage_limit_total IS NULL OR usage_limit_total > 0),
  usage_count INTEGER NOT NULL DEFAULT 0 CHECK (usage_count >= 0),
  starts_at_ms INTEGER NOT NULL,
  ends_at_ms INTEGER CHECK (ends_at_ms IS NULL OR ends_at_ms > starts_at_ms),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_promotions_active_starts
  ON promotions (is_active, starts_at_ms DESC);

CREATE TABLE cms_content_blocks (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  section_type TEXT NOT NULL CHECK (
    section_type IN ('HERO_BANNER', 'PURITY_GUIDE', 'POLICY_PAGE', 'ANNOUNCEMENT_BAR', 'EDITORIAL_STORY')
  ),
  title TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  is_published INTEGER NOT NULL DEFAULT 1 CHECK (is_published IN (0, 1)),
  updated_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_cms_blocks_type_pub
  ON cms_content_blocks (section_type, is_published);

-- 11. Customers (kid-Encrypted PII), Addresses, Wishlist, Carts & Checkout Sessions
CREATE TABLE customers (
  id TEXT PRIMARY KEY,
  phone_hash TEXT NOT NULL UNIQUE,
  email_hash TEXT UNIQUE,
  phone_enc TEXT NOT NULL,
  email_enc TEXT,
  full_name_enc TEXT NOT NULL,
  pan_enc TEXT,
  password_hash TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
) STRICT;

CREATE TABLE customer_addresses (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers(id),
  label TEXT NOT NULL,
  pincode TEXT NOT NULL CHECK (length(pincode) = 6),
  state_code TEXT NOT NULL,
  city TEXT NOT NULL,
  address_payload_enc TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_customer_addresses_owner
  ON customer_addresses (customer_id, id);

CREATE TABLE wishlist_items (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers(id),
  product_id TEXT NOT NULL REFERENCES products(id),
  created_at_ms INTEGER NOT NULL
) STRICT;

CREATE UNIQUE INDEX idx_wishlist_customer_product
  ON wishlist_items (customer_id, product_id);

CREATE INDEX idx_wishlist_customer_keyset
  ON wishlist_items (customer_id, created_at_ms DESC, id DESC);

CREATE TABLE carts (
  id TEXT PRIMARY KEY,
  customer_id TEXT UNIQUE REFERENCES customers(id),
  guest_token_hash TEXT UNIQUE,
  rate_snapshot_id TEXT REFERENCES metal_rate_snapshots(id),
  coupon_code TEXT,
  pincode TEXT,
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'MERGED', 'CONVERTED')),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
) STRICT;

CREATE TABLE cart_items (
  id TEXT PRIMARY KEY,
  cart_id TEXT NOT NULL REFERENCES carts(id),
  product_id TEXT NOT NULL REFERENCES products(id),
  variant_id TEXT NOT NULL REFERENCES product_variants(id),
  piece_id TEXT REFERENCES pieces(id),
  quantity INTEGER NOT NULL CHECK (quantity >= 1 AND quantity <= 50),
  engraving_text TEXT,
  gift_wrap INTEGER NOT NULL DEFAULT 0 CHECK (gift_wrap IN (0, 1)),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_cart_items_cart
  ON cart_items (cart_id, created_at_ms ASC);

CREATE TABLE checkout_sessions (
  id TEXT PRIMARY KEY,
  cart_id TEXT NOT NULL REFERENCES carts(id),
  customer_id TEXT NOT NULL REFERENCES customers(id),
  rate_snapshot_id TEXT NOT NULL REFERENCES metal_rate_snapshots(id),
  shipping_address_json_enc TEXT,
  shipping_pincode TEXT,
  shipping_state_code TEXT,
  delivery_option TEXT CHECK (
    delivery_option IS NULL
    OR delivery_option IN ('INSURED_STANDARD', 'INSURED_EXPRESS', 'INSURED_COD')
  ),
  coupon_code TEXT,
  gift_note TEXT,
  billing_gstin TEXT,
  kyc_pan_enc TEXT,
  reservation_id TEXT,
  reservation_expires_at_ms INTEGER,
  cf_order_id TEXT UNIQUE,
  cf_payment_session_id TEXT,
  payment_expires_at_ms INTEGER,
  quoted_grand_total_paise INTEGER NOT NULL CHECK (quoted_grand_total_paise >= 0),
  breakdown_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('DRAFT', 'AWAITING_PAYMENT', 'PAID', 'EXPIRED', 'CANCELLED')
  ),
  confirmed_order_id TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_checkout_sessions_customer
  ON checkout_sessions (customer_id, id);

-- 12. Orders, Frozen GST Order Lines, Payments, Insured Shipments, Returns & Refunds
CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  order_number TEXT NOT NULL UNIQUE,
  channel TEXT NOT NULL CHECK (channel IN ('ONLINE', 'POS')),
  customer_id TEXT REFERENCES customers(id),
  store_id TEXT NOT NULL REFERENCES stores(id),
  pos_shift_id TEXT REFERENCES pos_shifts(id),
  pos_terminal_id TEXT REFERENCES pos_terminals(id),
  staff_id TEXT REFERENCES staff_users(id),
  rate_snapshot_id TEXT NOT NULL REFERENCES metal_rate_snapshots(id),
  gst_invoice_number TEXT NOT NULL UNIQUE,
  fiscal_year TEXT NOT NULL,
  seller_gstin TEXT NOT NULL,
  buyer_gstin TEXT,
  kyc_pan_enc TEXT,
  place_of_supply_state_code TEXT NOT NULL,
  is_inter_state INTEGER NOT NULL CHECK (is_inter_state IN (0, 1)),
  subtotal_paise INTEGER NOT NULL CHECK (subtotal_paise >= 0),
  discount_total_paise INTEGER NOT NULL DEFAULT 0 CHECK (discount_total_paise >= 0),
  shipping_fee_paise INTEGER NOT NULL DEFAULT 0 CHECK (shipping_fee_paise >= 0),
  cgst_total_paise INTEGER NOT NULL DEFAULT 0 CHECK (cgst_total_paise >= 0),
  sgst_total_paise INTEGER NOT NULL DEFAULT 0 CHECK (sgst_total_paise >= 0),
  igst_total_paise INTEGER NOT NULL DEFAULT 0 CHECK (igst_total_paise >= 0),
  grand_total_paise INTEGER NOT NULL CHECK (grand_total_paise >= 0),
  payment_status TEXT NOT NULL CHECK (
    payment_status IN ('PENDING', 'PAID', 'PARTIALLY_REFUNDED', 'REFUNDED', 'FAILED')
  ),
  fulfillment_status TEXT NOT NULL CHECK (
    fulfillment_status IN ('CONFIRMED', 'PACKED', 'SHIPPED', 'DELIVERED', 'POS_HANDOVER', 'CANCELLED', 'RETURNED')
  ),
  archive_vault_r2_key TEXT NOT NULL,
  archive_sha256 TEXT NOT NULL,
  adjustments_json TEXT NOT NULL,
  shipping_address_enc TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_orders_customer_keyset
  ON orders (customer_id, created_at_ms DESC, id DESC);

CREATE INDEX idx_orders_store_keyset
  ON orders (store_id, created_at_ms DESC, id DESC);

CREATE INDEX idx_orders_created_keyset
  ON orders (created_at_ms DESC, id DESC);

CREATE TABLE order_lines (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  product_id TEXT NOT NULL REFERENCES products(id),
  variant_id TEXT NOT NULL REFERENCES product_variants(id),
  piece_id TEXT REFERENCES pieces(id),
  barcode_tag TEXT,
  huid_code TEXT,
  title_snapshot TEXT NOT NULL,
  hsn_code TEXT NOT NULL,
  purity TEXT NOT NULL CHECK (purity IN ('925', '990', '999')),
  quantity INTEGER NOT NULL CHECK (quantity >= 1 AND quantity <= 50),
  unit_gross_weight_mg INTEGER NOT NULL CHECK (unit_gross_weight_mg > 0),
  unit_less_weight_mg INTEGER NOT NULL DEFAULT 0 CHECK (unit_less_weight_mg >= 0),
  unit_net_weight_mg INTEGER NOT NULL CHECK (
    unit_net_weight_mg > 0 AND unit_net_weight_mg = unit_gross_weight_mg - unit_less_weight_mg
  ),
  applied_rate_per_gram_paise INTEGER NOT NULL CHECK (applied_rate_per_gram_paise > 0),
  metal_base_paise INTEGER NOT NULL CHECK (metal_base_paise >= 0),
  making_charge_paise INTEGER NOT NULL CHECK (making_charge_paise >= 0),
  stone_charge_paise INTEGER NOT NULL DEFAULT 0 CHECK (stone_charge_paise >= 0),
  allocated_discount_paise INTEGER NOT NULL DEFAULT 0 CHECK (allocated_discount_paise >= 0),
  taxable_amount_paise INTEGER NOT NULL CHECK (taxable_amount_paise >= 0),
  applied_cgst_bps INTEGER NOT NULL CHECK (applied_cgst_bps >= 0),
  applied_sgst_bps INTEGER NOT NULL CHECK (applied_sgst_bps >= 0),
  applied_igst_bps INTEGER NOT NULL CHECK (applied_igst_bps >= 0),
  tax_amount_paise INTEGER NOT NULL CHECK (tax_amount_paise >= 0),
  line_total_paise INTEGER NOT NULL CHECK (
    line_total_paise >= 0 AND line_total_paise = taxable_amount_paise + tax_amount_paise
  ),
  refunded_qty INTEGER NOT NULL DEFAULT 0 CHECK (refunded_qty >= 0 AND refunded_qty <= quantity),
  created_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_order_lines_order
  ON order_lines (order_id);

CREATE TABLE payment_transactions (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  method TEXT NOT NULL CHECK (method IN ('CASHFREE_ONLINE', 'POS_CASH', 'POS_UPI', 'POS_CARD')),
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  gateway_order_id TEXT,
  gateway_payment_id TEXT,
  status TEXT NOT NULL CHECK (
    status IN ('INITIATED', 'CAPTURED', 'FAILED', 'LATE_CAPTURE_REFUND_QUEUED')
  ),
  captured_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_payments_order
  ON payment_transactions (order_id);

CREATE TABLE shipments (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  carrier_tier TEXT NOT NULL CHECK (carrier_tier IN ('BVC_ESHIP', 'SEQUEL247', 'BLUEDART_DIRECT')),
  awb_number TEXT UNIQUE,
  insured_value_paise INTEGER NOT NULL CHECK (insured_value_paise >= 0),
  tamper_seal_serial TEXT,
  weighed_package_grams INTEGER CHECK (weighed_package_grams IS NULL OR weighed_package_grams > 0),
  packing_media_r2_key TEXT,
  stealth_label_verified INTEGER NOT NULL DEFAULT 0 CHECK (stealth_label_verified IN (0, 1)),
  otp_delivery_required INTEGER NOT NULL DEFAULT 1 CHECK (otp_delivery_required IN (0, 1)),
  status TEXT NOT NULL CHECK (
    status IN (
      'PENDING_PACKING',
      'READY_FOR_MANIFEST',
      'MANIFESTED',
      'IN_TRANSIT',
      'OUT_FOR_DELIVERY',
      'DELIVERED',
      'RTO_IN_TRANSIT',
      'RTO_DELIVERED'
    )
  ),
  manifested_at_ms INTEGER,
  delivered_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_shipments_order
  ON shipments (order_id);

CREATE TABLE returns (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  order_line_id TEXT NOT NULL REFERENCES order_lines(id),
  customer_id TEXT REFERENCES customers(id),
  return_channel TEXT NOT NULL CHECK (return_channel IN ('ONLINE_RVP', 'IN_STORE_DROP')),
  receiving_store_id TEXT NOT NULL REFERENCES stores(id),
  quantity INTEGER NOT NULL CHECK (quantity >= 1),
  reason_code TEXT NOT NULL,
  unboxing_media_r2_key TEXT,
  inspected_gross_weight_mg INTEGER,
  quarantine_status TEXT NOT NULL CHECK (
    quarantine_status IN (
      'REQUESTED',
      'IN_TRANSIT',
      'RETURNED_QUARANTINE',
      'QC_APPROVED_RESTOCKED',
      'QC_REJECTED'
    )
  ),
  inspected_by_staff_id TEXT REFERENCES staff_users(id),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_returns_customer
  ON returns (customer_id, id);

CREATE TABLE refunds (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  return_id TEXT REFERENCES returns(id),
  credit_note_number TEXT NOT NULL UNIQUE,
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  refunded_tax_paise INTEGER NOT NULL CHECK (refunded_tax_paise >= 0),
  gateway_refund_id TEXT UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'PROCESSED', 'FAILED')),
  archive_vault_r2_key TEXT NOT NULL,
  approved_by_staff_id TEXT REFERENCES staff_users(id),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_refunds_order
  ON refunds (order_id);

-- ============================================================================
-- DB_CORE ATOMIC BATCH TRIGGERS (RAISE(ABORT) Guards Replacing SELECT FOR UPDATE)
-- ============================================================================

-- Guard 1: Enforce legal physical silver piece state transitions & prevent double-selling
CREATE TRIGGER trg_piece_state_guard
BEFORE UPDATE ON pieces
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN OLD.status = 'sold' AND NEW.status != 'returned_quarantine'
      THEN RAISE(ABORT, 'PIECE_UNAVAILABLE')
    WHEN OLD.status = 'written_off'
      THEN RAISE(ABORT, 'PIECE_UNAVAILABLE')
    WHEN NEW.status = 'reserved' AND OLD.status != 'available'
      THEN RAISE(ABORT, 'PIECE_UNAVAILABLE')
    WHEN NEW.status = 'sold' AND OLD.status NOT IN ('available', 'reserved')
      THEN RAISE(ABORT, 'PIECE_UNAVAILABLE')
    WHEN OLD.status = 'returned_quarantine' AND NEW.status NOT IN ('available', 'written_off', 'returned_quarantine')
      THEN RAISE(ABORT, 'PIECE_QUARANTINED')
  END;
END;

CREATE TRIGGER trg_piece_no_delete
BEFORE DELETE ON pieces
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'PIECE_DELETE_FORBIDDEN');
END;

-- Guard 2: Abort batch immediately with deterministic code if stock balance goes negative
CREATE TRIGGER trg_inventory_balance_guard
BEFORE UPDATE ON inventory_balances
FOR EACH ROW
WHEN NEW.available_qty < 0 OR NEW.reserved_qty < 0 OR NEW.quarantine_qty < 0
BEGIN
  SELECT RAISE(ABORT, 'INSUFFICIENT_STOCK');
END;

-- Guard 3: Statutory GST Invoice & Order Financial Immutability
CREATE TRIGGER trg_orders_immutable_financials
BEFORE UPDATE ON orders
FOR EACH ROW
WHEN NEW.gst_invoice_number != OLD.gst_invoice_number
  OR NEW.grand_total_paise != OLD.grand_total_paise
  OR NEW.seller_gstin != OLD.seller_gstin
  OR NEW.rate_snapshot_id != OLD.rate_snapshot_id
BEGIN
  SELECT RAISE(ABORT, 'ORDER_FINANCIALS_IMMUTABLE');
END;

CREATE TRIGGER trg_orders_no_delete
BEFORE DELETE ON orders
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'ORDER_DELETE_FORBIDDEN');
END;
