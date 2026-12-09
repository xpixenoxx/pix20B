-- ============================================================================
-- Deterministic Silver Jewellery Seed Dataset for DB_CORE (Local & Vitest)
-- Integer Paise Money | Integer Milligrams (mg) Weight | Integer Basis Points
-- ============================================================================

-- 1. Effective-Dated Indian GST Schedules
INSERT INTO tax_rate_schedules (
  id, hsn_code, supply_kind, cgst_bps, sgst_bps, igst_bps,
  effective_from_ms, effective_until_ms, description, created_at_ms
) VALUES
  ('tax_711311_2017', '711311', 'GOODS', 150, 150, 300, 1498867200000, NULL, 'Indian GST 3% on Silver Jewellery (HSN 711311)', 1767225600000),
  ('tax_711411_2017', '711411', 'GOODS', 150, 150, 300, 1498867200000, NULL, 'Indian GST 3% on Silverware & Articles (HSN 711411)', 1767225600000),
  ('tax_998892_2017', '998892', 'JOB_WORK', 250, 250, 500, 1498867200000, NULL, 'Indian GST 5% on Jewellery Job Work / Engraving', 1767225600000),
  ('tax_996812_2017', '996812', 'SHIPPING', 900, 900, 1800, 1498867200000, NULL, 'Indian GST 18% on Standalone Logistics', 1767225600000);

-- 2. Statutory & Circuit-Breaker Compliance Config
INSERT INTO compliance_config (
  id, seller_legal_name, default_seller_gstin, default_seller_state_code,
  max_cash_tender_paise, pan_threshold_paise, max_cod_order_paise,
  silver_hallmark_policy, hallmark_mandatory_weight_mg,
  india_duty_bps, local_bullion_spread_bps,
  min_cost_floor_999_paise_per_gram, max_step_change_bps, max_feed_divergence_bps,
  rate_snapshot_ttl_ms, updated_at_ms
) VALUES (
  'india_default',
  'Chandi Heritage Silver Pvt Ltd',
  '29AABCC9250R1Z5',
  '29',
  19999999,
  20000000,
  250000,
  'MANDATORY_ABOVE_WEIGHT_MG',
  2000,
  600,
  150,
  7500,
  300,
  250,
  1800000,
  1767225600000
);

-- 3. Active Silver Rate Snapshot (999 = ₹98.00/g, 990 = ₹97.02/g, 925 = ₹90.65/g)
INSERT INTO metal_rate_snapshots (
  id, source, spot_xag_inr_paise_per_troy_oz, applied_duty_bps, applied_spread_bps,
  silver_999_paise_per_gram, silver_990_paise_per_gram, silver_925_paise_per_gram,
  is_manual_lock, locked_by_staff_id, effective_from_ms, valid_until_ms, created_at_ms
) VALUES (
  'rate_seed_2026_01',
  'SEED',
  283300,
  600,
  150,
  9800,
  9702,
  9065,
  0,
  NULL,
  1767225600000,
  1924992000000,
  1767225600000
);

-- 4. Stores & Fulfilment Hubs
INSERT INTO stores (
  id, code, name, gstin, state_code, pincode, address_json,
  is_online_warehouse, is_pos_enabled, is_active, created_at_ms, updated_at_ms
) VALUES
  ('store_blr_online', 'BLR-WH-01', 'Bengaluru Central Insured Vault', '29AABCC9250R1Z5', '29', '560001', '{"line1":"MG Road Vault Plaza","city":"Bengaluru","state":"Karnataka"}', 1, 0, 1, 1767225600000, 1767225600000),
  ('store_blr_flagship', 'BLR-JNR-01', 'Jayanagar 4th Block Flagship', '29AABCC9250R1Z5', '29', '560011', '{"line1":"11th Main, 4th Block Jayanagar","city":"Bengaluru","state":"Karnataka"}', 0, 1, 1, 1767225600000, 1767225600000),
  ('store_bom_bandra', 'BOM-BND-01', 'Mumbai Bandra West Boutique', '27AABCC9250R1Z9', '27', '400050', '{"line1":"Linking Road, Bandra West","city":"Mumbai","state":"Maharashtra"}', 0, 1, 1, 1767225600000, 1767225600000);

-- 4b. Deterministic Staff RBAC Accounts (Owner: OwnerSilver#2026! | Cashier: CashierSilver#2026!)
INSERT INTO staff_users (
  id, email, full_name, role, password_hash, assigned_store_id,
  is_active, last_step_up_auth_ms, created_at_ms, updated_at_ms
) VALUES
  ('staff_owner_01', 'owner@silverstore.in', 'Aarav Rao', 'OWNER', 'pbkdf2_sha256$1000$AQIDBAUGBwgJCgsMDQ4PEA$lAJEA8o9akGJ6H6UQW-wpzxqoJ9IG0y2VU7GVgR_v1o', NULL, 1, NULL, 1767225600000, 1767225600000),
  ('staff_cashier_blr_01', 'cashier.blr@silverstore.in', 'Meera Nair', 'CASHIER', 'pbkdf2_sha256$1000$EA8ODQwLCgkIBwYFBAMCAQ$Qv0twjGBVC3wRpsZn95-EWB7rJCQlav15D8D_Pr1rkI', 'store_blr_flagship', 1, NULL, 1767225600000, 1767225600000);

-- 5. Categories & Collections
INSERT INTO categories (
  id, slug, name, parent_id, default_hsn_code, return_window_days, is_returnable,
  sort_order, is_active, created_at_ms, updated_at_ms
) VALUES
  ('cat_rings', 'silver-rings', '925 Sterling Silver Rings', NULL, '711311', 7, 1, 1, 1, 1767225600000, 1767225600000),
  ('cat_necklaces', 'silver-necklaces', '925 Silver Necklaces & Harams', NULL, '711311', 7, 1, 2, 1, 1767225600000, 1767225600000),
  ('cat_earrings', 'silver-earrings', '925 Silver Studs & Jhumkas', NULL, '711311', 0, 0, 3, 1, 1767225600000, 1767225600000),
  ('cat_silverware', 'pure-silverware', '990 & 999 Pure Silver Idols & Pooja', NULL, '711411', 7, 1, 4, 1, 1767225600000, 1767225600000);

INSERT INTO collections (
  id, slug, title, description, hero_media_r2_key, hero_blur_data_url,
  sort_order, is_active, created_at_ms, updated_at_ms
) VALUES
  ('col_heritage_925', 'heritage-temple-925', 'Heritage Temple 925 Collection', 'Handcrafted nakshi and oxidised 925 temple jewellery.', 'collections/heritage-hero-1800w.webp', 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=', 1, 1, 1767225600000, 1767225600000),
  ('col_minimal_daily', 'minimalist-daily-925', 'Everyday Rhodium 925', 'Tarnish-resistant rhodium-plated daily wear sterling silver.', 'collections/minimal-hero-1800w.webp', 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=', 2, 1, 1767225600000, 1767225600000);

-- 6. Products, Variants, Media, Inventory Balances, Pieces & BIS Hallmarks
INSERT INTO products (
  id, slug, title, subtitle, description, category_id, primary_collection_id,
  hsn_code, purity, inventory_mode, making_charge_mode, making_charge_value, stone_charge_paise,
  reference_gross_weight_mg, reference_less_weight_mg, reference_net_weight_mg,
  custom_attributes_json, card_summary_json, status, published_at_ms, created_at_ms, updated_at_ms
) VALUES
  (
    'prod_nakshi_necklace_01',
    'mayura-nakshi-925-silver-necklace',
    'Mayura Nakshi 925 Silver Haram',
    'BIS Hallmarked 925 Temple Necklace with Kemp Stones',
    'Heirloom handcrafted 925 sterling silver temple haram featuring peacock motifs and Kemp stone settings.',
    'cat_necklaces',
    'col_heritage_925',
    '711311',
    '925',
    'TAGGED_PIECE',
    'PER_GRAM_PAISE',
    2800,
    45000,
    42500,
    2500,
    40000,
    '{"plating":"OXIDISED_ANTIQUE","occasion":["Wedding","Festive"],"stoneType":"Kemp","claspType":"S-Hook"}',
    '{"slug":"mayura-nakshi-925-silver-necklace","title":"Mayura Nakshi 925 Silver Haram","purity":"925","netWeightMg":40000,"inStock":true,"thumbnailR2Key":"products/mayura-400w.webp"}',
    'ACTIVE',
    1767225600000,
    1767225600000,
    1767225600000
  ),
  (
    'prod_solitaire_ring_02',
    'aria-rhodium-925-solitaire-ring',
    'Aria Rhodium 925 Silver Ring',
    'Everyday Rhodium-Plated 925 Sterling Band',
    'Precision-set cubic zirconia solitaire in tarnish-shielded 925 sterling silver.',
    'cat_rings',
    'col_minimal_daily',
    '711311',
    '925',
    'SKU_QUANTITY',
    'FLAT_PAISE',
    65000,
    15000,
    4800,
    300,
    4500,
    '{"plating":"RHODIUM","occasion":["Daily","Office"],"stoneType":"Cubic Zirconia","isAdjustable":false,"ringSizeIndian":"12"}',
    '{"slug":"aria-rhodium-925-solitaire-ring","title":"Aria Rhodium 925 Silver Ring","purity":"925","netWeightMg":4500,"inStock":true,"thumbnailR2Key":"products/aria-ring-400w.webp"}',
    'ACTIVE',
    1767229200000,
    1767229200000,
    1767229200000
  );

INSERT INTO product_variants (
  id, product_id, sku_code, title, size_label,
  gross_weight_mg, less_weight_mg, net_weight_mg,
  making_charge_override_paise, stone_charge_paise, is_active, sort_order, created_at_ms, updated_at_ms
) VALUES
  ('var_nakshi_std', 'prod_nakshi_necklace_01', 'SKU-925-NAKSHI-01', 'Standard 18-inch Haram', '18 in', 42500, 2500, 40000, NULL, 45000, 1, 1, 1767225600000, 1767225600000),
  ('var_aria_ring_12', 'prod_solitaire_ring_02', 'SKU-925-ARIA-R12', 'Indian Size 12', 'Size 12', 4800, 300, 4500, NULL, 15000, 1, 1, 1767229200000, 1767229200000);

INSERT INTO product_media (
  id, product_id, variant_id, r2_key_400w, r2_key_800w, r2_key_1800w,
  mime_type, alt_text, blur_data_url, width_px, height_px, sort_order, created_at_ms
) VALUES
  ('med_nakshi_01', 'prod_nakshi_necklace_01', NULL, 'products/mayura-400w.webp', 'products/mayura-800w.webp', 'products/mayura-1800w.webp', 'image/webp', 'Mayura Nakshi 925 Silver Haram front view', 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=', 1800, 1800, 1, 1767225600000),
  ('med_aria_01', 'prod_solitaire_ring_02', NULL, 'products/aria-ring-400w.webp', 'products/aria-ring-800w.webp', 'products/aria-ring-1800w.webp', 'image/webp', 'Aria Rhodium 925 Silver Ring closeup', 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=', 1800, 1800, 1, 1767229200000);

INSERT INTO inventory_balances (
  id, variant_id, store_id, available_qty, reserved_qty, quarantine_qty, updated_at_ms
) VALUES
  ('inv_nakshi_blr_wh', 'var_nakshi_std', 'store_blr_online', 2, 0, 0, 1767225600000),
  ('inv_aria_blr_wh', 'var_aria_ring_12', 'store_blr_online', 15, 0, 0, 1767229200000),
  ('inv_aria_blr_pos', 'var_aria_ring_12', 'store_blr_flagship', 8, 0, 0, 1767229200000);

INSERT INTO pieces (
  id, barcode_tag, product_id, variant_id, store_id, purity,
  gross_weight_mg, less_weight_mg, net_weight_mg,
  supplier_cost_paise, warehouse_bin_code, status,
  reservation_id, reserved_until_ms, sold_order_id, created_at_ms, updated_at_ms
) VALUES
  ('piece_925_000101', 'TAG-925-000101', 'prod_nakshi_necklace_01', 'var_nakshi_std', 'store_blr_online', '925', 42600, 2500, 40100, 310000, 'VAULT-A-BIN-04', 'available', NULL, NULL, NULL, 1767225600000, 1767225600000),
  ('piece_925_000102', 'TAG-925-000102', 'prod_nakshi_necklace_01', 'var_nakshi_std', 'store_blr_online', '925', 42400, 2500, 39900, 308500, 'VAULT-A-BIN-04', 'available', NULL, NULL, NULL, 1767225600000, 1767225600000),
  ('piece_925_000199', 'TAG-925-000199', 'prod_nakshi_necklace_01', 'var_nakshi_std', 'store_blr_flagship', '925', 42500, 2500, 40000, 309000, 'POS-SAFE-01', 'sold', NULL, NULL, 'ord_historical_01', 1767225600000, 1767225600000);

INSERT INTO hallmark_records (
  id, piece_id, huid_code, bis_assay_centre_name, bis_licence_no,
  certified_purity, certificate_r2_key, hallmarked_at_ms, created_at_ms
) VALUES
  ('hm_000101', 'piece_925_000101', 'H925BLR101', 'Bengaluru BIS Assay & Hallmarking Centre', 'HM/C-7790123412', '925', 'hallmarks/H925BLR101.pdf', 1767139200000, 1767225600000),
  ('hm_000102', 'piece_925_000102', 'H925BLR102', 'Bengaluru BIS Assay & Hallmarking Centre', 'HM/C-7790123412', '925', 'hallmarks/H925BLR102.pdf', 1767139200000, 1767225600000);

-- 7. Indian Serviceable PIN Master Sample (100%-Uptime Local Checkout ETA)
INSERT INTO serviceable_pincodes (
  pincode, city, district, state_code, state_name,
  is_serviceable, bvc_supported, sequel_supported, express_supported,
  cod_allowed, is_high_rto, eta_min_days, eta_max_days, updated_at_ms
) VALUES
  ('560001', 'Bengaluru', 'Bengaluru Urban', '29', 'Karnataka', 1, 1, 1, 1, 1, 0, 1, 2, 1767225600000),
  ('560011', 'Bengaluru', 'Bengaluru Urban', '29', 'Karnataka', 1, 1, 1, 1, 1, 0, 1, 2, 1767225600000),
  ('400001', 'Mumbai', 'Mumbai City', '27', 'Maharashtra', 1, 1, 1, 1, 1, 0, 2, 4, 1767225600000),
  ('400050', 'Mumbai', 'Mumbai Suburban', '27', 'Maharashtra', 1, 1, 1, 1, 1, 0, 2, 4, 1767225600000),
  ('110001', 'New Delhi', 'New Delhi', '07', 'Delhi', 1, 1, 1, 1, 1, 0, 2, 4, 1767225600000),
  ('600001', 'Chennai', 'Chennai', '33', 'Tamil Nadu', 1, 1, 1, 1, 1, 0, 2, 3, 1767225600000),
  ('500001', 'Hyderabad', 'Hyderabad', '36', 'Telangana', 1, 1, 1, 1, 1, 0, 2, 3, 1767225600000),
  ('700001', 'Kolkata', 'Kolkata', '19', 'West Bengal', 1, 1, 1, 1, 1, 0, 3, 5, 1767225600000),
  ('302001', 'Jaipur', 'Jaipur', '08', 'Rajasthan', 1, 1, 1, 1, 1, 0, 3, 5, 1767225600000),
  ('800001', 'Patna', 'Patna', '10', 'Bihar', 1, 1, 0, 1, 0, 1, 4, 6, 1767225600000),
  ('744301', 'Campbell Bay', 'Nicobar', '35', 'Andaman and Nicobar Islands', 0, 0, 0, 0, 0, 0, 10, 15, 1767225600000);

-- 8. Promotions & Headless CMS Content Blocks
INSERT INTO promotions (
  id, code, title, discount_kind, discount_value, min_order_paise, max_discount_paise,
  usage_limit_total, usage_count, starts_at_ms, ends_at_ms, is_active, created_at_ms, updated_at_ms
) VALUES (
  'promo_festive925',
  'FESTIVE925',
  '15% Off Making Charges on 925 Silver',
  'MAKING_CHARGE_PERCENT_BPS',
  1500,
  300000,
  100000,
  1000,
  0,
  1767225600000,
  1924992000000,
  1,
  1767225600000,
  1767225600000
);

INSERT INTO cms_content_blocks (
  id, slug, section_type, title, payload_json, is_published, updated_at_ms
) VALUES
  ('cms_home_hero', 'home-hero-primary', 'HERO_BANNER', 'BIS Hallmarked 925 Silver Heirlooms', '{"headline":"Pure 925 Sterling Silver","ctaLabel":"Explore Heritage","ctaHref":"/collections/heritage-temple-925"}', 1, 1767225600000),
  ('cms_purity_guide', 'silver-purity-guide', 'PURITY_GUIDE', 'Understanding 925, 990 & 999 Silver Purity', '{"tiers":["925 Sterling (92.5% Ag)","990 Fine Silverware (99.0% Ag)","999 Bullion Fine (99.9% Ag)"]}', 1, 1767225600000);
