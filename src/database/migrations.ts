/**
 * Ordered SQL migrations. Applied once each, inside a transaction, and recorded in schema_migrations.
 * Conventions (spec BL082/BL084): money is stored as integer minor units (cents), every tenant table carries
 * business_id, quantities are NUMERIC so weighed/measured items can be fractional.
 * Statements are separated by a semicolon at the end of a line.
 */
export interface Migration {
  id: string;
  sql: string;
}

const m001 = `
CREATE TABLE businesses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  plan text NOT NULL DEFAULT 'standard',
  status text NOT NULL DEFAULT 'active',
  tax_number text,
  currency text NOT NULL DEFAULT 'GBP',
  ui_language text NOT NULL DEFAULT 'en',
  address1 text, address2 text, town text, county text, post_code text, phone text, email text,
  service_charge_percentage numeric(6,3) NOT NULL DEFAULT 0,
  is_sale_price_inc_tax boolean NOT NULL DEFAULT true,
  is_eat_out_price_inc_tax boolean NOT NULL DEFAULT true,
  is_cost_price_inc_tax boolean NOT NULL DEFAULT false,
  show_inc_exc_tax_option boolean NOT NULL DEFAULT false,
  receipt_settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE roles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  name text NOT NULL,
  description text,
  permissions jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX roles_business ON roles(business_id);

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  email text NOT NULL,
  name text,
  password_hash text NOT NULL,
  mfa_secret text,
  is_owner boolean NOT NULL DEFAULT false,
  role_id uuid REFERENCES roles(id),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email ON users(lower(email));

CREATE TABLE locations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  name text NOT NULL,
  description text,
  address1 text, address2 text, town text, county text, post_code text, phone text,
  email_address text,
  time_zone text NOT NULL DEFAULT 'Europe/London',
  language text NOT NULL DEFAULT 'en',
  show_tabs boolean NOT NULL DEFAULT false,
  number_of_tabs integer NOT NULL DEFAULT 0 CHECK (number_of_tabs BETWEEN 0 AND 999),
  tab_spend_limit integer,
  is_warehouse boolean NOT NULL DEFAULT false,
  is_default boolean NOT NULL DEFAULT false,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX locations_business ON locations(business_id);

CREATE TABLE devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  location_id uuid NOT NULL REFERENCES locations(id),
  name text NOT NULL,
  description text,
  device_type text NOT NULL DEFAULT 'till' CHECK (device_type IN ('till','handheld','kitchen_display','kiosk')),
  price_mode text NOT NULL DEFAULT 'eat_in' CHECK (price_mode IN ('eat_in','eat_out')),
  default_dining_option text NOT NULL DEFAULT 'eat_in' CHECK (default_dining_option IN ('eat_in','take_away','delivery')),
  mandatory_customer boolean NOT NULL DEFAULT false,
  pay_button_enabled boolean NOT NULL DEFAULT true,
  print_order_tickets boolean NOT NULL DEFAULT true,
  is_enabled boolean NOT NULL DEFAULT true,
  licence_key text NOT NULL,
  licence_status text NOT NULL DEFAULT 'unbound' CHECK (licence_status IN ('unbound','bound')),
  bound_fingerprint text,
  bound_at timestamptz,
  ticket_prefix text NOT NULL DEFAULT '',
  next_ticket_number integer NOT NULL DEFAULT 1,
  last_sync_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX devices_business ON devices(business_id);
CREATE UNIQUE INDEX devices_licence ON devices(licence_key);

CREATE TABLE staff (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  name text NOT NULL,
  role_id uuid NOT NULL REFERENCES roles(id),
  main_location_id uuid REFERENCES locations(id),
  show_at_all_locations boolean NOT NULL DEFAULT true,
  location_ids uuid[] NOT NULL DEFAULT '{}',
  hourly_rate integer NOT NULL DEFAULT 0,
  pin_hash text NOT NULL,
  swipe_card_hash text,
  reference_code text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX staff_business ON staff(business_id);

CREATE TABLE tax_rates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  name text NOT NULL,
  description text,
  percentage numeric(7,4) NOT NULL CHECK (percentage >= 0 AND percentage <= 100),
  tax_code text,
  is_deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tax_rates_business ON tax_rates(business_id);

CREATE TABLE tax_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  name text NOT NULL,
  kind text NOT NULL DEFAULT 'standard' CHECK (kind IN ('standard','combined')),
  tax_rate_ids uuid[] NOT NULL DEFAULT '{}',
  is_deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tax_groups_business ON tax_groups(business_id);

CREATE TABLE tender_types (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  name text NOT NULL,
  description text,
  colour text NOT NULL DEFAULT '#0B5CAD',
  till_order integer NOT NULL DEFAULT 0,
  classification text NOT NULL CHECK (classification IN ('cash','card','other')),
  is_integrated boolean NOT NULL DEFAULT false,
  show_in_other_tenders boolean NOT NULL DEFAULT false,
  is_enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tender_types_business ON tender_types(business_id);

CREATE TABLE refund_reasons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  name text NOT NULL,
  description text,
  return_to_stock boolean NOT NULL DEFAULT true,
  is_deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE discount_reasons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  name text NOT NULL,
  default_percentage numeric(6,3),
  is_deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE cash_reasons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  kind text NOT NULL CHECK (kind IN ('no_sale','petty_cash','float_adjust','void')),
  name text NOT NULL,
  is_deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE suppliers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  name text NOT NULL,
  description text,
  address1 text, address2 text, town text, county text, post_code text,
  contact_number text, contact_number2 text, email_address text,
  type text,
  reference_code text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE brands (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE order_channels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE courses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  name text NOT NULL,
  course_number integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  parent_id uuid REFERENCES categories(id),
  name text NOT NULL,
  description text,
  report_category_id uuid REFERENCES categories(id),
  order_channel_ids uuid[] NOT NULL DEFAULT '{}',
  course_id uuid REFERENCES courses(id),
  is_wet boolean NOT NULL DEFAULT false,
  button_colour text NOT NULL DEFAULT '#0175A8',
  sort_position integer NOT NULL DEFAULT 0,
  nominal_code text,
  show_on_till boolean NOT NULL DEFAULT true,
  popup_note text,
  is_deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX categories_business ON categories(business_id);

CREATE TABLE products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  name text NOT NULL,
  description text,
  category_id uuid REFERENCES categories(id),
  product_type text NOT NULL DEFAULT 'standard' CHECK (product_type IN ('standard','weighed','measured')),
  sale_price integer NOT NULL DEFAULT 0,
  is_sale_price_inc_tax boolean NOT NULL DEFAULT true,
  eat_out_price integer,
  is_eat_out_price_inc_tax boolean NOT NULL DEFAULT true,
  cost_price integer NOT NULL DEFAULT 0,
  is_cost_price_inc_tax boolean NOT NULL DEFAULT false,
  sale_tax_group_id uuid REFERENCES tax_groups(id),
  eat_out_tax_group_id uuid REFERENCES tax_groups(id),
  barcode text,
  sku text,
  brand_id uuid REFERENCES brands(id),
  supplier_id uuid REFERENCES suppliers(id),
  button_colour text,
  size text,
  colour text,
  sell_on_till boolean NOT NULL DEFAULT true,
  sell_on_web boolean NOT NULL DEFAULT false,
  sort_position integer NOT NULL DEFAULT 0,
  rrp integer,
  order_code text,
  article_code text,
  popup_note text,
  tare_weight numeric(10,3),
  age_restriction integer,
  is_variable_price boolean NOT NULL DEFAULT false,
  loyalty_points integer,
  exclude_from_loyalty boolean NOT NULL DEFAULT false,
  unit_of_sale text,
  track_stock boolean NOT NULL DEFAULT true,
  is_archived boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX products_business ON products(business_id);
CREATE UNIQUE INDEX products_barcode ON products(business_id, barcode) WHERE barcode IS NOT NULL AND is_archived = false;

CREATE TABLE multiple_choice_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  name text NOT NULL,
  description text,
  min_selection integer NOT NULL DEFAULT 0 CHECK (min_selection >= 0),
  max_selection integer NOT NULL DEFAULT 1 CHECK (max_selection >= 1),
  till_order integer NOT NULL DEFAULT 0,
  options jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (max_selection >= min_selection)
);

CREATE TABLE product_mc_groups (
  business_id uuid NOT NULL REFERENCES businesses(id),
  product_id uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  group_id uuid NOT NULL REFERENCES multiple_choice_groups(id) ON DELETE CASCADE,
  sort_position integer NOT NULL DEFAULT 0,
  PRIMARY KEY (product_id, group_id)
);

CREATE TABLE product_stock (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  product_id uuid NOT NULL REFERENCES products(id),
  location_id uuid NOT NULL REFERENCES locations(id),
  current_stock numeric(14,3) NOT NULL DEFAULT 0,
  min_stock integer,
  max_stock integer,
  alerts boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (product_id, location_id)
);
CREATE INDEX product_stock_business ON product_stock(business_id, location_id);

CREATE TABLE stock_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  product_id uuid NOT NULL REFERENCES products(id),
  location_id uuid NOT NULL REFERENCES locations(id),
  qty_change numeric(14,3) NOT NULL,
  stock_after numeric(14,3) NOT NULL,
  reason text NOT NULL,
  note text,
  cost_price integer,
  ref_type text,
  ref_id uuid,
  staff_id uuid,
  user_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stock_events_product ON stock_events(business_id, product_id, created_at);

CREATE TABLE stock_takes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  location_id uuid NOT NULL REFERENCES locations(id),
  reference_number text NOT NULL,
  note text,
  filter jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','completed','cancelled')),
  created_by_user_id uuid,
  created_by_staff_id uuid,
  device_id uuid,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE stock_take_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stock_take_id uuid NOT NULL REFERENCES stock_takes(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES products(id),
  expected numeric(14,3) NOT NULL,
  counted numeric(14,3),
  UNIQUE (stock_take_id, product_id)
);

CREATE TABLE customer_types (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  name text NOT NULL,
  description text,
  discount numeric(6,3) NOT NULL DEFAULT 0,
  default_expiry_days integer,
  default_max_credit integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  title text, forename text, surname text, business_name text,
  date_of_birth date,
  expiry_date date,
  notes text,
  contact_number text, contact_number2 text,
  email_address text,
  customer_type_id uuid REFERENCES customer_types(id),
  max_credit integer NOT NULL DEFAULT 0,
  current_balance integer NOT NULL DEFAULT 0,
  card_number text,
  current_points integer NOT NULL DEFAULT 0,
  sign_up_location_id uuid REFERENCES locations(id),
  marketing_consent boolean NOT NULL DEFAULT false,
  address jsonb NOT NULL DEFAULT '{}'::jsonb,
  reference_code text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX customers_business ON customers(business_id);
CREATE UNIQUE INDEX customers_card ON customers(business_id, card_number) WHERE card_number IS NOT NULL;

CREATE TABLE seating_areas (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  location_id uuid NOT NULL REFERENCES locations(id),
  name text NOT NULL,
  description text,
  sort_position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE seating_tables (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  seating_area_id uuid NOT NULL REFERENCES seating_areas(id) ON DELETE CASCADE,
  name text NOT NULL,
  shape text NOT NULL DEFAULT 'square' CHECK (shape IN ('square','circle','star')),
  seats integer NOT NULL DEFAULT 2,
  pos_x integer NOT NULL DEFAULT 0,
  pos_y integer NOT NULL DEFAULT 0,
  width integer NOT NULL DEFAULT 80,
  height integer NOT NULL DEFAULT 80,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE end_of_days (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  location_id uuid NOT NULL REFERENCES locations(id),
  device_id uuid NOT NULL REFERENCES devices(id),
  opening_staff_id uuid,
  closing_staff_id uuid,
  start_time timestamptz NOT NULL DEFAULT now(),
  end_time timestamptz,
  opening_float integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  report jsonb,
  counted jsonb,
  expected_cash integer,
  counted_cash integer,
  variance integer,
  notes text,
  reference_code text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX end_of_days_one_open ON end_of_days(device_id) WHERE status = 'open';

CREATE TABLE cash_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  end_of_day_id uuid NOT NULL REFERENCES end_of_days(id),
  device_id uuid NOT NULL REFERENCES devices(id),
  location_id uuid NOT NULL REFERENCES locations(id),
  kind text NOT NULL CHECK (kind IN ('float_adjust','petty_cash','no_sale')),
  amount integer NOT NULL DEFAULT 0,
  reason_id uuid REFERENCES cash_reasons(id),
  reason text,
  note text,
  staff_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  location_id uuid NOT NULL REFERENCES locations(id),
  device_id uuid REFERENCES devices(id),
  staff_id uuid REFERENCES staff(id),
  user_id uuid REFERENCES users(id),
  customer_id uuid REFERENCES customers(id),
  end_of_day_id uuid REFERENCES end_of_days(id),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','held','ordered','completed','cancelled')),
  txn_number integer NOT NULL,
  barcode text NOT NULL,
  ticket_number text,
  dining_option text NOT NULL DEFAULT 'eat_in' CHECK (dining_option IN ('eat_in','take_away','delivery')),
  price_mode text NOT NULL DEFAULT 'eat_in' CHECK (price_mode IN ('eat_in','eat_out')),
  table_id uuid REFERENCES seating_tables(id),
  tab_number integer,
  tab_name text,
  tab_spend_limit integer,
  covers integer,
  is_inc_tax boolean NOT NULL DEFAULT true,
  original_transaction_id uuid REFERENCES transactions(id),
  basket_discount jsonb,
  subtotal integer NOT NULL DEFAULT 0,
  discount_total integer NOT NULL DEFAULT 0,
  tax_total integer NOT NULL DEFAULT 0,
  total integer NOT NULL DEFAULT 0,
  paid integer NOT NULL DEFAULT 0,
  change_given integer NOT NULL DEFAULT 0,
  taxes jsonb NOT NULL DEFAULT '[]'::jsonb,
  notes text,
  client_ref text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX transactions_business_date ON transactions(business_id, created_at);
CREATE INDEX transactions_status ON transactions(business_id, status);
CREATE UNIQUE INDEX transactions_barcode ON transactions(business_id, barcode);
CREATE UNIQUE INDEX transactions_client_ref ON transactions(business_id, client_ref) WHERE client_ref IS NOT NULL;

CREATE TABLE transaction_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  transaction_id uuid NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  parent_item_id uuid REFERENCES transaction_items(id) ON DELETE CASCADE,
  product_id uuid REFERENCES products(id),
  category_id uuid,
  mc_group_id uuid,
  mc_option_id text,
  name text NOT NULL,
  quantity numeric(14,3) NOT NULL,
  unit_price integer NOT NULL,
  price_inc_tax boolean NOT NULL DEFAULT true,
  cost_price integer NOT NULL DEFAULT 0,
  tax_group_id uuid,
  tax_rates jsonb NOT NULL DEFAULT '[]'::jsonb,
  tax_amount integer NOT NULL DEFAULT 0,
  discount jsonb,
  discount_amount integer NOT NULL DEFAULT 0,
  basket_discount_portion integer NOT NULL DEFAULT 0,
  net_amount integer NOT NULL DEFAULT 0,
  line_total integer NOT NULL DEFAULT 0,
  refund_reason_id uuid REFERENCES refund_reasons(id),
  original_item_id uuid REFERENCES transaction_items(id),
  notes text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','voided')),
  ordered_at timestamptz,
  voided_at timestamptz,
  voided_by_staff_id uuid,
  void_reason text,
  sort integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX transaction_items_txn ON transaction_items(transaction_id);
CREATE INDEX transaction_items_original ON transaction_items(original_item_id);

CREATE TABLE tenders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  transaction_id uuid NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  tender_type_id uuid NOT NULL REFERENCES tender_types(id),
  classification text NOT NULL,
  name text NOT NULL,
  amount integer NOT NULL,
  change_given integer NOT NULL DEFAULT 0,
  idempotency_key text,
  provider text,
  provider_ref text,
  last4 text,
  staff_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX tenders_idempotency ON tenders(business_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE kitchen_tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  transaction_id uuid NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  location_id uuid NOT NULL REFERENCES locations(id),
  channel_id uuid REFERENCES order_channels(id),
  channel_name text,
  kind text NOT NULL DEFAULT 'new' CHECK (kind IN ('new','void','reprint')),
  ticket_number text,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','printed','bumped')),
  created_at timestamptz NOT NULL DEFAULT now(),
  bumped_at timestamptz
);
CREATE INDEX kitchen_tickets_status ON kitchen_tickets(business_id, location_id, status);

CREATE TABLE printers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  location_id uuid NOT NULL REFERENCES locations(id),
  device_id uuid REFERENCES devices(id),
  name text NOT NULL,
  brand text NOT NULL DEFAULT 'POS80',
  role text NOT NULL DEFAULT 'order' CHECK (role IN ('receipt','order','label')),
  connection_type text NOT NULL DEFAULT 'ethernet' CHECK (connection_type IN ('usb','ethernet','bluetooth','serial','virtual','builtin')),
  ip_address text,
  port integer,
  bridge_device_id text,
  channels jsonb NOT NULL DEFAULT '[]'::jsonb,
  is_enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE peripherals (
  id text NOT NULL,
  business_id uuid NOT NULL REFERENCES businesses(id),
  location_id uuid,
  device_id uuid,
  config jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, id)
);

CREATE TABLE audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  staff_id uuid,
  user_id uuid,
  device_id uuid,
  action text NOT NULL,
  entity text NOT NULL,
  entity_id text,
  reason text,
  before jsonb,
  after jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_business ON audit_logs(business_id, created_at);
`;


/** Phase 2 batch 1-2: misc products, tax exempt, 86ing, note presets, service charge, service stages, courses firing, move/merge. */
const m002 = `
ALTER TABLE products ADD COLUMN is_tax_exemptable boolean NOT NULL DEFAULT false;
ALTER TABLE transactions ADD COLUMN tax_exempt boolean NOT NULL DEFAULT false;
ALTER TABLE transactions ADD COLUMN service_charge integer NOT NULL DEFAULT 0;
ALTER TABLE transactions ADD COLUMN service_charge_disabled boolean NOT NULL DEFAULT false;
ALTER TABLE transactions ADD COLUMN service_stage_id uuid;
ALTER TABLE transactions ADD COLUMN service_stage_at timestamptz;
ALTER TABLE transaction_items ADD COLUMN is_misc boolean NOT NULL DEFAULT false;
ALTER TABLE transaction_items ADD COLUMN tax_exemptable boolean NOT NULL DEFAULT false;
ALTER TABLE transaction_items ADD COLUMN course_id uuid;
ALTER TABLE transaction_items ADD COLUMN fired_at timestamptz;
ALTER TABLE businesses ADD COLUMN service_charge_covers_threshold integer NOT NULL DEFAULT 0;
ALTER TABLE businesses ADD COLUMN set_covers_on_table_plan boolean NOT NULL DEFAULT false;

CREATE TABLE product_unavailable (
  business_id uuid NOT NULL REFERENCES businesses(id),
  product_id uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  location_id uuid NOT NULL REFERENCES locations(id),
  staff_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (product_id, location_id)
);

CREATE TABLE note_presets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  name text NOT NULL,
  category_ids uuid[] NOT NULL DEFAULT '{}',
  sort_position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX note_presets_business ON note_presets(business_id);

CREATE TABLE service_stages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  location_id uuid REFERENCES locations(id),
  name text NOT NULL,
  colour text,
  alert_minutes integer,
  sort_position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX service_stages_business ON service_stages(business_id);

ALTER TABLE kitchen_tickets DROP CONSTRAINT kitchen_tickets_kind_check;
ALTER TABLE kitchen_tickets ADD CONSTRAINT kitchen_tickets_kind_check CHECK (kind IN ('new','void','reprint','fire','move'));
`;

const m003 = `
ALTER TABLE businesses ADD COLUMN timezone text NOT NULL DEFAULT 'Europe/London';

CREATE TABLE promotions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  name text NOT NULL,
  promotion_type text NOT NULL CHECK (promotion_type IN ('x_for_y','x_for_price','percentage','meal_deal')),
  is_enabled boolean NOT NULL DEFAULT true,
  priority integer NOT NULL DEFAULT 50,
  buy_quantity integer,
  pay_quantity integer,
  price integer,
  percentage numeric(6,2),
  scope text NOT NULL DEFAULT 'all' CHECK (scope IN ('all','category','product')),
  category_ids uuid[] NOT NULL DEFAULT '{}',
  product_ids uuid[] NOT NULL DEFAULT '{}',
  mix_and_match boolean NOT NULL DEFAULT false,
  is_exclusive boolean NOT NULL DEFAULT false,
  start_date date,
  end_date date,
  start_time text,
  end_time text,
  days jsonb NOT NULL DEFAULT '[]',
  dining text NOT NULL DEFAULT 'all' CHECK (dining IN ('all','eat_in','eat_out')),
  customer_type_ids uuid[] NOT NULL DEFAULT '{}',
  location_ids uuid[] NOT NULL DEFAULT '{}',
  meal_groups jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX promotions_business ON promotions(business_id);

ALTER TABLE transaction_items ADD COLUMN promotion_discount integer NOT NULL DEFAULT 0;
ALTER TABLE transaction_items ADD COLUMN promotion_id uuid REFERENCES promotions(id);
ALTER TABLE transactions ADD COLUMN promotions jsonb NOT NULL DEFAULT '[]';

CREATE TABLE price_bands (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  name text NOT NULL,
  priority integer NOT NULL DEFAULT 50 CHECK (priority BETWEEN 1 AND 99),
  is_enabled boolean NOT NULL DEFAULT true,
  adjust_percentage numeric(6,2),
  location_ids uuid[] NOT NULL DEFAULT '{}',
  device_ids uuid[] NOT NULL DEFAULT '{}',
  days jsonb NOT NULL DEFAULT '[]',
  start_time text,
  end_time text,
  start_date date,
  end_date date,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX price_bands_business ON price_bands(business_id);
CREATE TABLE price_band_prices (
  price_band_id uuid NOT NULL REFERENCES price_bands(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES products(id),
  business_id uuid NOT NULL REFERENCES businesses(id),
  price integer NOT NULL,
  eat_out_price integer,
  PRIMARY KEY (price_band_id, product_id)
);
ALTER TABLE transaction_items ADD COLUMN price_band_id uuid REFERENCES price_bands(id);

ALTER TABLE products ADD COLUMN variant_group_id uuid;
ALTER TABLE products ADD COLUMN variant_group_name text;
ALTER TABLE products ADD COLUMN master_product_id uuid REFERENCES products(id);
ALTER TABLE products ADD COLUMN master_quantity numeric(10,3) NOT NULL DEFAULT 1;
ALTER TABLE products ADD COLUMN unit_of_purchase text;
ALTER TABLE products ADD COLUMN units_per_purchase numeric(10,3);
ALTER TABLE categories ADD COLUMN age_restriction integer;
ALTER TABLE staff ADD COLUMN is_minor boolean NOT NULL DEFAULT false;
`;

const m004 = `ALTER TABLE devices ADD COLUMN device_group text;
ALTER TABLE price_bands ADD COLUMN device_group text;`;

const m005 = `
ALTER TABLE businesses ADD COLUMN loyalty_enabled boolean NOT NULL DEFAULT false, ADD COLUMN point_value integer NOT NULL DEFAULT 1, ADD COLUMN minimum_points integer NOT NULL DEFAULT 1, ADD COLUMN points_per_spend integer NOT NULL DEFAULT 1, ADD COLUMN qualifying_spend integer NOT NULL DEFAULT 100, ADD COLUMN pro_rata boolean NOT NULL DEFAULT false;
ALTER TABLE tender_types ADD COLUMN account_kind text CHECK(account_kind IN ('credit','note','points'));
ALTER TABLE tenders ADD COLUMN account_kind text, ADD COLUMN note_code text, ADD COLUMN note_balance integer;
ALTER TABLE transactions ADD COLUMN earned_points integer NOT NULL DEFAULT 0, ADD COLUMN points_customer_id uuid REFERENCES customers(id);
CREATE TABLE credit_notes(business_id uuid NOT NULL REFERENCES businesses(id),barcode text PRIMARY KEY,balance integer NOT NULL CHECK(balance>=0));
CREATE TABLE repayments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),business_id uuid NOT NULL REFERENCES businesses(id),customer_id uuid NOT NULL REFERENCES customers(id),end_of_day_id uuid NOT NULL REFERENCES end_of_days(id),staff_id uuid NOT NULL REFERENCES staff(id),amount integer NOT NULL CHECK(amount>0),reference uuid NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(business_id,reference));
`;
const m006 = `
CREATE TABLE stock_documents(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id uuid NOT NULL REFERENCES businesses(id),
 kind text NOT NULL CHECK(kind IN ('transfer','purchase_order')), status text NOT NULL CHECK(status IN ('draft','sent','received')),
 source_id uuid REFERENCES locations(id), location_id uuid NOT NULL REFERENCES locations(id), supplier_id uuid REFERENCES suppliers(id),
 expected_date date, grn text, note text, lines jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), received_at timestamptz,
 UNIQUE(business_id,grn)
);
CREATE INDEX stock_documents_by_business ON stock_documents(business_id,kind,created_at);
ALTER TABLE businesses ADD COLUMN age_checks_enabled boolean NOT NULL DEFAULT false;
UPDATE businesses SET age_checks_enabled=true WHERE EXISTS(SELECT 1 FROM products WHERE business_id=businesses.id AND age_restriction>0) OR EXISTS(SELECT 1 FROM categories WHERE business_id=businesses.id AND age_restriction>0);
`;
const m007 = `
ALTER TABLE devices ADD COLUMN till_settings jsonb NOT NULL DEFAULT '{}';
ALTER TABLE businesses ADD COLUMN display_image text, ADD COLUMN tipping_enabled boolean NOT NULL DEFAULT false, ADD COLUMN measurements_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE transactions ADD COLUMN tip integer NOT NULL DEFAULT 0;
ALTER TABLE tenders ADD COLUMN tip integer NOT NULL DEFAULT 0;
`;
const m008 = `
CREATE TABLE clocking_types(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),business_id uuid NOT NULL REFERENCES businesses(id),name text NOT NULL,multiplier numeric(6,3) NOT NULL DEFAULT 1,UNIQUE(business_id,name));
CREATE TABLE clockings(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),business_id uuid NOT NULL REFERENCES businesses(id),staff_id uuid NOT NULL REFERENCES staff(id),location_id uuid NOT NULL REFERENCES locations(id),started_at timestamptz NOT NULL DEFAULT now(),ended_at timestamptz,type_id uuid REFERENCES clocking_types(id),multiplier numeric(6,3) NOT NULL,hourly_rate integer NOT NULL);
CREATE UNIQUE INDEX clocked_in ON clockings(staff_id) WHERE ended_at IS NULL;
ALTER TABLE devices ADD COLUMN auto_close boolean NOT NULL DEFAULT false;
ALTER TABLE tender_types ADD COLUMN server_banked boolean NOT NULL DEFAULT false;
CREATE TABLE banking_shifts(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),business_id uuid NOT NULL REFERENCES businesses(id),staff_id uuid NOT NULL REFERENCES staff(id),device_id uuid NOT NULL REFERENCES devices(id),opened_at timestamptz NOT NULL DEFAULT now(),closed_at timestamptz);
CREATE UNIQUE INDEX one_banking_shift ON banking_shifts(staff_id) WHERE closed_at IS NULL;
ALTER TABLE tenders ADD COLUMN shift_id uuid REFERENCES banking_shifts(id);
`;
const m009 = `
CREATE TABLE storefronts(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),business_id uuid NOT NULL REFERENCES businesses(id),location_id uuid NOT NULL UNIQUE REFERENCES locations(id),title text NOT NULL,description text,colour text,is_enabled boolean NOT NULL DEFAULT false,delivery_fee integer NOT NULL DEFAULT 0,minimum_order integer NOT NULL DEFAULT 0,radius_km numeric(8,2),latitude numeric(10,6),longitude numeric(10,6),service_price integer NOT NULL DEFAULT 0,deposit integer NOT NULL DEFAULT 0,capacity integer NOT NULL DEFAULT 10,product_limit integer NOT NULL DEFAULT 100,category_ids uuid[] NOT NULL DEFAULT '{}',product_ids uuid[] NOT NULL DEFAULT '{}');
CREATE TABLE web_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),business_id uuid NOT NULL REFERENCES businesses(id),store_id uuid NOT NULL REFERENCES storefronts(id),customer_name text NOT NULL,phone text NOT NULL,address text,fulfilment text NOT NULL,slot timestamptz,table_id uuid REFERENCES seating_tables(id),covers integer,lines jsonb NOT NULL DEFAULT '[]',total integer NOT NULL,delivery_fee integer NOT NULL DEFAULT 0,deposit integer NOT NULL DEFAULT 0,status text NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX online_sales ON web_orders(business_id,store_id,slot);
`;
const m010 = `
ALTER TABLE products ADD COLUMN container_fee integer NOT NULL DEFAULT 0;
ALTER TABLE transaction_items ADD COLUMN container_fee integer NOT NULL DEFAULT 0;
ALTER TABLE transactions ADD COLUMN container_fees integer NOT NULL DEFAULT 0, ADD COLUMN cash_discount integer NOT NULL DEFAULT 0;
ALTER TABLE businesses ADD COLUMN cash_discount_enabled boolean NOT NULL DEFAULT false, ADD COLUMN cash_discount_fixed integer NOT NULL DEFAULT 0, ADD COLUMN cash_discount_percent numeric(6,2) NOT NULL DEFAULT 0;
`;
const m011 = `
CREATE TABLE installed_apps(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),business_id uuid NOT NULL REFERENCES businesses(id),location_id uuid NOT NULL REFERENCES locations(id),app text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(location_id,app));
CREATE TABLE api_devices(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),business_id uuid NOT NULL REFERENCES businesses(id),name text NOT NULL,token_hash text NOT NULL UNIQUE,requests integer NOT NULL DEFAULT 0,usage_day date NOT NULL DEFAULT current_date,enabled boolean NOT NULL DEFAULT true);
CREATE TABLE webhooks(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),business_id uuid NOT NULL REFERENCES businesses(id),name text NOT NULL,url text NOT NULL,entity text NOT NULL,enabled boolean NOT NULL DEFAULT true);
CREATE TABLE webhook_queue(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),business_id uuid NOT NULL REFERENCES businesses(id),hook_id uuid NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,entity text NOT NULL,action text NOT NULL,entity_id text,created_at timestamptz NOT NULL DEFAULT now(),sent_at timestamptz);
ALTER TABLE users ADD COLUMN pending_mfa text, ADD COLUMN mfa_step bigint;
CREATE TABLE dashboard_widgets(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),business_id uuid NOT NULL REFERENCES businesses(id),name text NOT NULL,report_key text NOT NULL,recipient text,frequency text NOT NULL DEFAULT 'none',created_at timestamptz NOT NULL DEFAULT now());
`;
const m012 = `
CREATE TABLE payment_links(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),business_id uuid NOT NULL REFERENCES businesses(id),description text NOT NULL,amount integer NOT NULL CHECK(amount>0),expires_at timestamptz NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),simulated_at timestamptz);
CREATE TABLE message_outbox(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),business_id uuid NOT NULL REFERENCES businesses(id),channel text NOT NULL,recipient text NOT NULL,kind text NOT NULL,payload jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),reference text,UNIQUE(business_id,reference));
ALTER TABLE transactions ADD COLUMN hold_reference text, ADD COLUMN hold_amount integer, ADD COLUMN hold_captured integer, ADD COLUMN hold_terminal text;
CREATE UNIQUE INDEX hold_reference_once ON transactions(business_id,hold_reference);
`;
const m013 = `
ALTER TABLE transactions ADD COLUMN satisfaction smallint CHECK(satisfaction BETWEEN 1 AND 5), ADD COLUMN review text;
CREATE UNIQUE INDEX booking_table ON web_orders(store_id,slot,table_id) WHERE status='confirmed' AND fulfilment='booking';
`;
const m014 = `
ALTER TABLE businesses ADD COLUMN must_order_on_tab boolean NOT NULL DEFAULT false;
ALTER TABLE storefronts ADD COLUMN logo_url text, ADD COLUMN cover_url text, ADD COLUMN tagline text, ADD COLUMN gallery text, ADD COLUMN dark_theme boolean NOT NULL DEFAULT false;
ALTER TABLE payment_links ADD COLUMN transaction_id uuid REFERENCES transactions(id), ADD COLUMN table_id uuid REFERENCES seating_tables(id), ADD COLUMN staff_id uuid REFERENCES staff(id);
`;
const m015 = `
ALTER TABLE web_orders ADD COLUMN source text, ADD COLUMN external_id text;
CREATE UNIQUE INDEX connector_order_unique ON web_orders(store_id,source,external_id);
`;
const m016 = `
CREATE TABLE location_areas(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),business_id uuid NOT NULL REFERENCES businesses(id),name text NOT NULL,parent_id uuid REFERENCES location_areas(id),UNIQUE(business_id,name));
ALTER TABLE locations ADD COLUMN area_id uuid REFERENCES location_areas(id), ADD COLUMN receipt_footer text;
ALTER TABLE users ADD COLUMN site_id uuid REFERENCES locations(id);
CREATE TABLE product_groups(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),business_id uuid NOT NULL REFERENCES businesses(id),name text NOT NULL,product_ids uuid[] NOT NULL,UNIQUE(business_id,name));
CREATE TABLE site_rules(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),business_id uuid NOT NULL REFERENCES businesses(id),area_id uuid NOT NULL REFERENCES location_areas(id),kind text NOT NULL,target_id uuid NOT NULL,group_id uuid REFERENCES product_groups(id),UNIQUE(business_id,kind,target_id,area_id));
CREATE TABLE export_jobs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),business_id uuid NOT NULL REFERENCES businesses(id),requested_by uuid NOT NULL REFERENCES users(id),created_at timestamptz NOT NULL DEFAULT now(),date_from timestamptz NOT NULL,date_to timestamptz NOT NULL,status text NOT NULL DEFAULT 'queued',data text);
CREATE TABLE billing_profiles(business_id uuid PRIMARY KEY REFERENCES businesses(id),charge_period text,amount integer,next_collection date,payment_method_label text);
CREATE TABLE capital_offers(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),business_id uuid NOT NULL REFERENCES businesses(id),amount integer NOT NULL,details text NOT NULL,expires_at timestamptz NOT NULL);
`;
const m017 = `
ALTER TABLE businesses ADD COLUMN post_tax_discounts boolean NOT NULL DEFAULT false, ADD COLUMN ebt_authorized boolean NOT NULL DEFAULT false;
ALTER TABLE devices ADD COLUMN ticket_limit integer NOT NULL DEFAULT 999 CHECK(ticket_limit IN (999,9999,99999));
ALTER TABLE categories ADD COLUMN image_url text;
ALTER TABLE products ADD COLUMN image_url text, ADD COLUMN benefit text CHECK(benefit IN ('snap','cash'));
ALTER TABLE transaction_items ADD COLUMN benefit text;
ALTER TABLE tender_types ADD COLUMN rounding_step integer NOT NULL DEFAULT 0 CHECK(rounding_step IN (0,5,10,25,50)), ADD COLUMN surcharge_percent numeric(4,2) NOT NULL DEFAULT 0 CHECK(surcharge_percent BETWEEN 0 AND 3), ADD COLUMN benefit text CHECK(benefit IN ('snap','cash'));
ALTER TABLE tenders ADD COLUMN benefit text;
ALTER TABLE transactions ADD COLUMN cash_adjustment integer NOT NULL DEFAULT 0, ADD COLUMN surcharge integer NOT NULL DEFAULT 0;
`;
const m018 = `
ALTER TABLE customers ADD COLUMN minutes integer NOT NULL DEFAULT 0 CHECK(minutes>=0), ADD COLUMN stamps integer NOT NULL DEFAULT 0, ADD COLUMN voucher_balance integer NOT NULL DEFAULT 0 CHECK(voucher_balance>=0);
ALTER TABLE products ADD COLUMN gift_card boolean NOT NULL DEFAULT false, ADD COLUMN bundle_minutes integer NOT NULL DEFAULT 0;
ALTER TABLE transactions ADD COLUMN review_token uuid UNIQUE DEFAULT gen_random_uuid();
ALTER TABLE transaction_items ADD COLUMN minutes integer NOT NULL DEFAULT 0, ADD COLUMN gift_card boolean NOT NULL DEFAULT false;
ALTER TABLE tender_types DROP CONSTRAINT tender_types_account_kind_check;
ALTER TABLE tender_types ADD CONSTRAINT tender_types_account_kind_check CHECK(account_kind IN ('credit','points','note','voucher','gift'));
CREATE TABLE gift_cards(business_id uuid NOT NULL REFERENCES businesses(id),item_id uuid NOT NULL UNIQUE REFERENCES transaction_items(id),barcode text PRIMARY KEY,issued integer NOT NULL CHECK(issued>0),balance integer NOT NULL CHECK(balance>=0),revoked boolean NOT NULL DEFAULT false,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE minute_usage(business_id uuid NOT NULL REFERENCES businesses(id),id uuid PRIMARY KEY,customer_id uuid NOT NULL REFERENCES customers(id),staff_id uuid NOT NULL REFERENCES staff(id),amount integer NOT NULL CHECK(amount>0),created_at timestamptz NOT NULL DEFAULT now());
`;
const m019 = `
ALTER TABLE tender_types ADD COLUMN standalone boolean NOT NULL DEFAULT false;
ALTER TABLE tenders ADD COLUMN offline_status text CHECK (offline_status IN ('pending','approved','declined')), ADD COLUMN offline_resolved_at timestamptz;
UPDATE tenders SET offline_status = 'pending' WHERE provider = 'queued-offline';
ALTER TABLE businesses ADD COLUMN payments_mode text NOT NULL DEFAULT 'full' CHECK (payments_mode IN ('full','lite')),
  ADD COLUMN payout_schedule text NOT NULL DEFAULT 'standard' CHECK (payout_schedule IN ('standard','next_day')),
  ADD COLUMN payout_account_last4 text CHECK (payout_account_last4 ~ '^[0-9]{4}$'),
  ADD COLUMN tronc_method text NOT NULL DEFAULT 'hours' CHECK (tronc_method IN ('hours','equal')),
  ADD COLUMN tronc_include_service_charge boolean NOT NULL DEFAULT false,
  ADD COLUMN caller_id_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN invoice_prefix text NOT NULL DEFAULT 'INV-', ADD COLUMN invoice_next integer NOT NULL DEFAULT 1 CHECK (invoice_next > 0), ADD COLUMN invoice_terms_days integer NOT NULL DEFAULT 30 CHECK (invoice_terms_days BETWEEN 0 AND 365);
ALTER TABLE products ADD COLUMN lottery boolean NOT NULL DEFAULT false;
ALTER TABLE cash_movements DROP CONSTRAINT cash_movements_kind_check;
ALTER TABLE cash_movements ADD CONSTRAINT cash_movements_kind_check CHECK (kind IN ('float_adjust','petty_cash','no_sale','lottery_payout'));
CREATE UNIQUE INDEX lottery_ticket_once ON cash_movements (business_id, reason) WHERE kind = 'lottery_payout';
CREATE TABLE invoices (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id uuid NOT NULL REFERENCES businesses(id), number text NOT NULL, transaction_id uuid NOT NULL REFERENCES transactions(id), customer_id uuid NOT NULL REFERENCES customers(id), issued_at timestamptz NOT NULL DEFAULT now(), due_at timestamptz NOT NULL, notes text, created_by uuid, UNIQUE (business_id, number), UNIQUE (transaction_id));
CREATE TABLE passkeys (id text PRIMARY KEY, business_id uuid NOT NULL REFERENCES businesses(id), user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, public_key text NOT NULL, counter bigint NOT NULL DEFAULT 0, transports text, name text NOT NULL DEFAULT 'Passkey', created_at timestamptz NOT NULL DEFAULT now(), last_used_at timestamptz);
CREATE TABLE auth_challenges (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), kind text NOT NULL CHECK (kind IN ('passkey_register','passkey_login','qr_login')), user_id uuid REFERENCES users(id) ON DELETE CASCADE, challenge text NOT NULL, approved_user_id uuid REFERENCES users(id) ON DELETE CASCADE, consumed boolean NOT NULL DEFAULT false, expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE user_identities (provider text NOT NULL CHECK (provider IN ('google','apple')), subject text NOT NULL, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (provider, subject));
`;
const m020 = `
INSERT INTO tender_types (business_id, name, description, colour, till_order, classification, is_integrated, standalone, show_in_other_tenders) SELECT b.id, 'Standalone Payments', 'Card machine in standalone mode', '#5B6B7A', 5, 'card', false, true, true FROM businesses b WHERE NOT EXISTS (SELECT 1 FROM tender_types t WHERE t.business_id = b.id AND t.standalone);
`;
export const MIGRATIONS: Migration[] = [
  { id: '001_initial_schema', sql: m001 },
  { id: '002_phase2_till_hospitality', sql: m002 },
  { id: '003_phase2_catalogue_promotions', sql: m003 },
  { id:'004_device_groups',sql:m004 },
  {id:'005_accounts',sql:m005},
  {id:'006_stock_documents',sql:m006},
  {id:'007_hardware_tips',sql:m007},
  {id:'008_workforce',sql:m008},
  {id:'009_online',sql:m009},
  {id:'010_deposits',sql:m010},
  {id:'011_integrations',sql:m011},
  {id:'012_payment_tools',sql:m012},
  {id:'013_satisfaction',sql:m013},
  {id:'014_booking_branding',sql:m014},
  {id:'015_connector_orders',sql:m015},
  {id:'016_enterprise',sql:m016},
  {id:'017_settlement',sql:m017},
  {id:'018_customer_rewards',sql:m018},
  { id: '019_later_completion', sql: m019 },
  // F059: businesses created before 019 get the Standalone Payments tender too.
  { id: '020_standalone_backfill', sql: m020 },
];
