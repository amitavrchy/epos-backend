import type { Queryable } from '../database/database.service.js';
import { DEFAULT_ROLES } from '../auth/permissions.js';
import { hashSecret, randomKey } from '../auth/crypto.js';

export interface SeededBusiness {
  businessId: string;
  locationId: string;
  deviceId: string;
  ownerRoleId: string;
  managerStaffId: string;
}

/** Default setup for a new business: location, till device, roles, a manager (PIN 1234), taxes, tenders, reasons. */
export async function seedBusinessDefaults(q: Queryable, businessId: string, opts: { currency?: string } = {}): Promise<SeededBusiness> {
  const [loc] = await q.query(
    `INSERT INTO locations (business_id, name, is_default, show_tabs, number_of_tabs) VALUES ($1, 'Main location', true, true, 20) RETURNING id`,
    [businessId],
  );
  const [dev] = await q.query(
    `INSERT INTO devices (business_id, location_id, name, licence_key, ticket_prefix) VALUES ($1, $2, 'Till 1', $3, 'A') RETURNING id`,
    [businessId, loc.id, randomKey()],
  );
  const roleIds: string[] = [];
  for (const r of DEFAULT_ROLES) {
    const [row] = await q.query('INSERT INTO roles (business_id, name, description, permissions) VALUES ($1,$2,$3,$4::text::jsonb) RETURNING id', [
      businessId,
      r.name,
      r.description,
      JSON.stringify(r.permissions),
    ]);
    roleIds.push(row.id);
  }
  // BL069: staff numeric password defaults to 1234.
  const [mgr] = await q.query(
    `INSERT INTO staff (business_id, name, role_id, main_location_id, pin_hash) VALUES ($1, 'Manager', $2, $3, $4) RETURNING id`,
    [businessId, roleIds[0], loc.id, hashSecret('1234')],
  );

  const vat = opts.currency === 'USD' ? 8.875 : 20;
  const [std] = await q.query(`INSERT INTO tax_rates (business_id, name, percentage, tax_code) VALUES ($1, 'Standard', $2, 'S') RETURNING id`, [businessId, vat]);
  const [zero] = await q.query(`INSERT INTO tax_rates (business_id, name, percentage, tax_code) VALUES ($1, 'Zero', 0, 'Z') RETURNING id`, [businessId]);
  await q.query(`INSERT INTO tax_groups (business_id, name, kind, tax_rate_ids) VALUES ($1, 'Standard', 'standard', $2), ($1, 'Zero rated', 'standard', $3)`, [
    businessId,
    [std.id],
    [zero.id],
  ]);

  await q.query(
    `INSERT INTO tender_types (business_id, name, description, colour, till_order, classification, is_integrated) VALUES
      ($1, 'Cash', 'Cash payments', '#2E9E5B', 1, 'cash', false),
      ($1, 'Card', 'Standalone card machine', '#0B5CAD', 2, 'card', false),
      ($1, 'Integrated Card', 'Integrated card terminal', '#013BAE', 3, 'card', true),
      ($1, 'Voucher', 'Paper vouchers', '#E8A317', 4, 'other', false)`,
    [businessId],
  );
  // F059: card machine in standalone mode (4G fallback) is recorded with the Standalone Payments tender.
  await q.query(
    `INSERT INTO tender_types (business_id, name, description, colour, till_order, classification, is_integrated, standalone, show_in_other_tenders)
     VALUES ($1, 'Standalone Payments', 'Card machine in standalone mode', '#5B6B7A', 5, 'card', false, true, true)`,
    [businessId],
  );
  await q.query(
    `INSERT INTO refund_reasons (business_id, name, return_to_stock) VALUES ($1, 'Customer return', true), ($1, 'Damaged / faulty', false), ($1, 'Wrong item', true)`,
    [businessId],
  );
  await q.query(`INSERT INTO discount_reasons (business_id, name, default_percentage) VALUES ($1, 'Staff discount', 20), ($1, 'Manager discretion', NULL), ($1, 'Damaged item', 10)`, [
    businessId,
  ]);
  await q.query(
    `INSERT INTO cash_reasons (business_id, kind, name) VALUES
      ($1, 'no_sale', 'Give change'), ($1, 'no_sale', 'Check float'),
      ($1, 'petty_cash', 'Supplies'), ($1, 'petty_cash', 'Cleaning'),
      ($1, 'float_adjust', 'Top up float'), ($1, 'float_adjust', 'Remove excess cash'),
      ($1, 'void', 'Customer changed mind'), ($1, 'void', 'Kitchen error')`,
    [businessId],
  );
  await q.query(`INSERT INTO order_channels (business_id, name) VALUES ($1, 'Kitchen'), ($1, 'Bar')`, [businessId]);
  await q.query(`INSERT INTO courses (business_id, name, course_number) VALUES ($1, 'Starters', 1), ($1, 'Mains', 2), ($1, 'Desserts', 3)`, [businessId]);
  await q.query(`INSERT INTO customer_types (business_id, name, discount) VALUES ($1, 'Standard', 0), ($1, 'Trade', 10)`, [businessId]);
  return { businessId, locationId: loc.id, deviceId: dev.id, ownerRoleId: roleIds[0], managerStaffId: mgr.id };
}
