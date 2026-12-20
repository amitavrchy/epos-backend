/**
 * Demo data: `npm run build && npm run seed`. Creates (once) a demo business with catalogue, modifiers, staff,
 * a seating area and stock so the till and Back Office have something to show.
 * Login: demo@example.com / demo1234 ; till staff "Manager" PIN 1234, "Casey" (cashier) PIN 1111.
 */
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { DatabaseService } from './database/database.service.js';
import { AuthService } from './auth/auth.service.js';
import { hashSecret } from './auth/crypto.js';

const EMAIL = process.env.SEED_EMAIL ?? 'demo@example.com';

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  const db = app.get(DatabaseService);
  const auth = app.get(AuthService);
  if (await db.one('SELECT 1 FROM users WHERE lower(email) = $1', [EMAIL])) {
    console.log('demo business already exists (' + EMAIL + ')');
    await app.close();
    return;
  }
  const reg = await auth.register({ businessName: 'Demo Cafe & Store', email: EMAIL, password: 'demo1234', name: 'Demo Owner', currency: 'GBP' });
  const b = reg.business.id as string;
  const loc = reg.defaults.locationId;
  await db.tx(async (q) => {
    const ch = Object.fromEntries((await q.query('SELECT id, name FROM order_channels WHERE business_id = $1', [b])).map((r) => [r.name, r.id]));
    const [tg] = await q.query(`SELECT id FROM tax_groups WHERE business_id = $1 AND name = 'Standard'`, [b]);
    const [zero] = await q.query(`SELECT id FROM tax_groups WHERE business_id = $1 AND name = 'Zero rated'`, [b]);
    const cat = async (name: string, colour: string, sort: number, channels: string[], isWet = false) =>
      (
        await q.query('INSERT INTO categories (business_id, name, button_colour, sort_position, order_channel_ids, is_wet) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id', [
          b,
          name,
          colour,
          sort,
          channels,
          isWet,
        ])
      )[0].id as string;
    const hot = await cat('Hot drinks', '#005A7D', 1, [ch.Bar], true);
    const cold = await cat('Cold drinks', '#0175A8', 2, [ch.Bar], true);
    const food = await cat('Food', '#003A54', 3, [ch.Kitchen]);
    const bakery = await cat('Bakery', '#03A0DC', 4, [ch.Kitchen]);
    const retail = await cat('Retail', '#013BAE', 5, []);
    const [sup] = await q.query(`INSERT INTO suppliers (business_id, name, email_address) VALUES ($1, 'Fresh Foods Ltd', 'orders@freshfoods.example') RETURNING id`, [b]);
    const prods: Array<[string, string, number, number | null, number, string | null, boolean?]> = [
      ['Espresso', hot, 250, 230, 40, null],
      ['Latte', hot, 340, 320, 70, null],
      ['Cappuccino', hot, 340, 320, 70, null],
      ['Tea', hot, 220, 200, 20, null],
      ['Cola', cold, 250, null, 60, '5000112637922'],
      ['Orange juice', cold, 280, null, 90, '5000112637939'],
      ['Still water', cold, 150, null, 25, '5000112637946'],
      ['Burger', food, 1050, 950, 350, null],
      ['Club sandwich', food, 750, 690, 250, null],
      ['Soup of the day', food, 550, 500, 120, null],
      ['Croissant', bakery, 260, 240, 60, '2000000000015'],
      ['Muffin', bakery, 280, 260, 70, '2000000000022'],
      ['Coffee beans 250g', retail, 899, null, 400, '5012345678900'],
      ['Gift item (open price)', retail, 0, null, 0, null, true],
    ];
    const ids: Record<string, string> = {};
    for (const [i, [name, category, price, eatOut, cost, barcode, variable]] of prods.entries()) {
      const zeroRated = category === bakery || name.startsWith('Coffee beans');
      const [p] = await q.query(
        `INSERT INTO products (business_id, name, category_id, sale_price, eat_out_price, cost_price, barcode, sale_tax_group_id, supplier_id, sort_position, is_variable_price, track_stock)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [b, name, category, price, eatOut, cost, barcode, zeroRated ? zero.id : tg.id, sup.id, i, !!variable, !variable],
      );
      ids[name] = p.id;
      if (!variable) {
        await q.query('INSERT INTO product_stock (business_id, product_id, location_id, current_stock, min_stock, max_stock, alerts) VALUES ($1,$2,$3,$4,$5,$6,true)', [
          b,
          p.id,
          loc,
          category === retail ? 12 : 60,
          category === retail ? 5 : 10,
          category === retail ? 30 : 120,
        ]);
      }
    }
    const [milk] = await q.query(
      `INSERT INTO multiple_choice_groups (business_id, name, min_selection, max_selection, options) VALUES ($1, 'Milk', 0, 1, $2::text::jsonb) RETURNING id`,
      [b, JSON.stringify([{ id: 'oat', name: 'Oat milk', salePrice: 40 }, { id: 'soy', name: 'Soy milk', salePrice: 40 }, { id: 'skim', name: 'Skimmed', salePrice: 0 }])],
    );
    const [cook] = await q.query(
      `INSERT INTO multiple_choice_groups (business_id, name, min_selection, max_selection, options) VALUES ($1, 'Burger extras', 0, 3, $2::text::jsonb) RETURNING id`,
      [b, JSON.stringify([{ id: 'cheese', name: 'Cheese', salePrice: 100 }, { id: 'bacon', name: 'Bacon', salePrice: 150 }, { id: 'nopickle', name: 'No pickles', salePrice: 0 }])],
    );
    for (const n of ['Latte', 'Cappuccino']) await q.query('INSERT INTO product_mc_groups (business_id, product_id, group_id) VALUES ($1,$2,$3)', [b, ids[n], milk.id]);
    await q.query('INSERT INTO product_mc_groups (business_id, product_id, group_id) VALUES ($1,$2,$3)', [b, ids.Burger, cook.id]);
    const [cashier] = await q.query(`SELECT id FROM roles WHERE business_id = $1 AND name LIKE 'Cashier%'`, [b]);
    await q.query(`INSERT INTO staff (business_id, name, role_id, main_location_id, pin_hash, hourly_rate) VALUES ($1, 'Casey', $2, $3, $4, 1150)`, [b, cashier.id, loc, hashSecret('1111')]);
    const [area] = await q.query(`INSERT INTO seating_areas (business_id, location_id, name) VALUES ($1,$2,'Main floor') RETURNING id`, [b, loc]);
    for (let i = 1; i <= 8; i++) {
      await q.query('INSERT INTO seating_tables (business_id, seating_area_id, name, shape, seats, pos_x, pos_y) VALUES ($1,$2,$3,$4,$5,$6,$7)', [
        b,
        area.id,
        'T' + i,
        i % 3 === 0 ? 'circle' : 'square',
        i % 2 ? 2 : 4,
        40 + ((i - 1) % 4) * 140,
        40 + Math.floor((i - 1) / 4) * 140,
      ]);
    }
    await q.query(
      `UPDATE businesses SET address1 = '1 High Street', town = 'Leeds', post_code = 'LS1 1AA', tax_number = 'GB000000000', receipt_settings = $2::text::jsonb WHERE id = $1`,
      [b, JSON.stringify({ message: 'Thank you for visiting!', refundDays: 28, showTaxBreakdown: true, printBarcode: true, printReceiptAfterEachTransaction: true })],
    );
  });
  console.log('seeded demo business: ' + EMAIL + ' / demo1234 (device "Till 1", staff Manager PIN 1234, Casey PIN 1111)');
  await app.close();
}

await main();
