const { Pool } = require('pg');
const Database = require('better-sqlite3');
const path = require('path');

// Use PostgreSQL on Railway (DATABASE_URL set automatically), SQLite locally
const isPostgres = !!process.env.DATABASE_URL;
console.log('DATABASE MODE:', isPostgres ? 'PostgreSQL ✅' : 'SQLite ⚠️ (data will not persist on Railway)');

let pool;
let sqliteDb;

if (isPostgres) {
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_URL.includes('localhost') ? false : { rejectUnauthorized: false },
    connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 30000,
    max: 5
  });
  pool.on('error', (err) => console.error('PostgreSQL pool error:', err.message));
} else {
  sqliteDb = new Database(path.join(__dirname, 'khori.db'));
}

async function testConnection() {
  if (!isPostgres) return;
  try {
    const client = await pool.connect();
    console.log('PostgreSQL connected successfully ✅');
    client.release();
  } catch (err) {
    console.error('PostgreSQL connection failed ❌:', err.message);
    console.error('DATABASE_URL starts with:', process.env.DATABASE_URL?.substring(0, 30));
  }
}

async function initDb() {
  const schema = `
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password TEXT,
      is_admin INTEGER DEFAULT 0,
      google_id TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS products (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      price REAL NOT NULL,
      stock INTEGER DEFAULT 0,
      image TEXT DEFAULT 'placeholder.jpg',
      category TEXT DEFAULT 'general',
      dimension TEXT,
      material TEXT,
      care_instructions TEXT,
      origin TEXT,
      craft_type TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS orders (
      id SERIAL PRIMARY KEY,
      user_id INTEGER,
      total REAL NOT NULL,
      status TEXT DEFAULT 'pending',
      paypal_order_id TEXT,
      name TEXT,
      email TEXT,
      phone TEXT,
      address TEXT,
      city TEXT,
      zip TEXT,
      country TEXT,
      upi_txn_id TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS order_items (
      id SERIAL PRIMARY KEY,
      order_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      quantity INTEGER NOT NULL,
      price REAL NOT NULL,
      FOREIGN KEY (order_id) REFERENCES orders(id),
      FOREIGN KEY (product_id) REFERENCES products(id)
    );
    CREATE TABLE IF NOT EXISTS wishlists (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, product_id)
    );
    CREATE TABLE IF NOT EXISTS reviews (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      order_id INTEGER NOT NULL,
      rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
      comment TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, product_id, order_id)
    );
    CREATE TABLE IF NOT EXISTS banners (
      id SERIAL PRIMARY KEY,
      image TEXT NOT NULL,
      eyebrow TEXT,
      heading TEXT,
      subheading TEXT,
      cta_text TEXT,
      cta_link TEXT,
      active INTEGER DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS password_resets (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      token TEXT NOT NULL UNIQUE,
      expires_at TIMESTAMP NOT NULL,
      used INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS invoices (
      id SERIAL PRIMARY KEY,
      customer_name TEXT NOT NULL,
      customer_phone TEXT,
      customer_address TEXT,
      total REAL NOT NULL,
      discount_amount REAL DEFAULT 0,
      notes TEXT,
      created_by INTEGER,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS invoice_items (
      id SERIAL PRIMARY KEY,
      invoice_id INTEGER NOT NULL,
      product_id INTEGER,
      product_name TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      unit_price REAL NOT NULL,
      FOREIGN KEY (invoice_id) REFERENCES invoices(id)
    );
    CREATE TABLE IF NOT EXISTS categories (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      parent_id INTEGER DEFAULT NULL,
      sort_order INTEGER DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS carts (
      session_id TEXT PRIMARY KEY,
      user_id INTEGER DEFAULT NULL,
      items TEXT NOT NULL DEFAULT '[]',
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `;

  if (isPostgres) {
    await pool.query(schema);
    await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS dimension TEXT`);
    await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS material TEXT`);
    await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS care_instructions TEXT`);
    await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS origin TEXT`);
    await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS craft_type TEXT`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS google_id TEXT`);
    await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS images TEXT`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS phone TEXT`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS upi_txn_id TEXT`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS coupon_code TEXT`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount REAL DEFAULT 0`);
    await pool.query(`CREATE TABLE IF NOT EXISTS reviews (
      id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL, product_id INTEGER NOT NULL,
      order_id INTEGER NOT NULL, rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
      comment TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, product_id, order_id)
    )`);
    await pool.query(`ALTER TABLE reviews ADD COLUMN IF NOT EXISTS hidden INTEGER DEFAULT 0`).catch(() => {});
    await pool.query(`ALTER TABLE reviews ADD COLUMN IF NOT EXISTS reviewer_name TEXT`).catch(() => {});
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS review_request_sent_at TEXT`).catch(() => {});
    // Contributors (individual sellers) and product approval
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT`).catch(() => {});
    await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS seller_id INTEGER`).catch(() => {});
    await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS approved INTEGER DEFAULT 1`).catch(() => {});
    await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS approval_status TEXT`).catch(() => {});
    await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS approval_note TEXT`).catch(() => {});
    await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS artist_name TEXT`).catch(() => {});
    // One-time data changes run once, recorded in app_migrations
    await pool.query(`CREATE TABLE IF NOT EXISTS app_migrations (name TEXT PRIMARY KEY, ran_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`).catch(() => {});
    {
      const done = await pool.query(`SELECT 1 FROM app_migrations WHERE name = 'artist_raya_2026_12'`).catch(() => ({ rows: [1] }));
      if (!done.rows.length) {
        await pool.query(`UPDATE products SET artist_name = 'Raya Bhattacharjee'`);
        await pool.query(`INSERT INTO app_migrations (name) VALUES ('artist_raya_2026_12')`);
        console.log('[Migration] Artist name set to Raya Bhattacharjee on existing products');
      }
    }
    await pool.query(`CREATE TABLE IF NOT EXISTS banners (
      id SERIAL PRIMARY KEY, image TEXT NOT NULL, eyebrow TEXT, heading TEXT,
      subheading TEXT, cta_text TEXT, cta_link TEXT, active INTEGER DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`);
    await pool.query(`ALTER TABLE users ALTER COLUMN password DROP NOT NULL`).catch(() => {});
    await pool.query(`ALTER TABLE banners ADD COLUMN IF NOT EXISTS sort_order INTEGER DEFAULT 0`).catch(() => {});
    await pool.query(`CREATE TABLE IF NOT EXISTS password_resets (id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL, token TEXT NOT NULL UNIQUE, expires_at TIMESTAMP NOT NULL, used INTEGER DEFAULT 0)`).catch(() => {});
    await pool.query(`CREATE TABLE IF NOT EXISTS invoices (
      id SERIAL PRIMARY KEY, customer_name TEXT NOT NULL, customer_phone TEXT,
      customer_address TEXT, shipping_name TEXT, shipping_phone TEXT,
      shipping_address TEXT, shipping_city TEXT, shipping_state TEXT, shipping_pincode TEXT,
      total REAL NOT NULL, discount_amount REAL DEFAULT 0,
      notes TEXT, created_by INTEGER, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`);
    await pool.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS shipping_name TEXT`);
    await pool.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS shipping_phone TEXT`);
    await pool.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS shipping_address TEXT`);
    await pool.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS shipping_city TEXT`);
    await pool.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS shipping_state TEXT`);
    await pool.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS shipping_pincode TEXT`);
    await pool.query(`CREATE TABLE IF NOT EXISTS invoice_items (
      id SERIAL PRIMARY KEY, invoice_id INTEGER NOT NULL, product_id INTEGER,
      product_name TEXT NOT NULL, quantity INTEGER NOT NULL, unit_price REAL NOT NULL,
      FOREIGN KEY (invoice_id) REFERENCES invoices(id)
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS category_discounts (category TEXT PRIMARY KEY, discount_pct REAL NOT NULL DEFAULT 0)`).catch(() => {});
    await pool.query(`CREATE TABLE IF NOT EXISTS categories (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      parent_id INTEGER DEFAULT NULL,
      sort_order INTEGER DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`).catch(() => {});
    await pool.query(`CREATE TABLE IF NOT EXISTS carts (
      session_id TEXT PRIMARY KEY,
      user_id INTEGER DEFAULT NULL,
      items TEXT NOT NULL DEFAULT '[]',
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`).catch(() => {});
    await seedDefaultCategories(pool, true);
  } else {
    sqliteDb.exec(schema.replace(/SERIAL PRIMARY KEY/g, 'INTEGER PRIMARY KEY AUTOINCREMENT').replace(/TIMESTAMP/g, 'DATETIME'));
    try { sqliteDb.exec(`ALTER TABLE products ADD COLUMN dimension TEXT`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE products ADD COLUMN material TEXT`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE products ADD COLUMN care_instructions TEXT`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE products ADD COLUMN origin TEXT`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE products ADD COLUMN craft_type TEXT`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE users ADD COLUMN google_id TEXT`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE products ADD COLUMN images TEXT`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE orders ADD COLUMN phone TEXT`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE orders ADD COLUMN upi_txn_id TEXT`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE orders ADD COLUMN coupon_code TEXT`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE orders ADD COLUMN discount REAL DEFAULT 0`); } catch (_) {}
    try { sqliteDb.exec(`CREATE TABLE IF NOT EXISTS reviews (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, product_id INTEGER NOT NULL, order_id INTEGER NOT NULL, rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5), comment TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, UNIQUE(user_id, product_id, order_id))`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE reviews ADD COLUMN hidden INTEGER DEFAULT 0`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE reviews ADD COLUMN reviewer_name TEXT`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE orders ADD COLUMN review_request_sent_at TEXT`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE users ADD COLUMN role TEXT`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE products ADD COLUMN seller_id INTEGER`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE products ADD COLUMN approved INTEGER DEFAULT 1`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE products ADD COLUMN approval_status TEXT`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE products ADD COLUMN approval_note TEXT`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE products ADD COLUMN artist_name TEXT`); } catch (_) {}
    try {
      sqliteDb.exec(`CREATE TABLE IF NOT EXISTS app_migrations (name TEXT PRIMARY KEY, ran_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
      if (!sqliteDb.prepare(`SELECT 1 FROM app_migrations WHERE name = 'artist_raya_2026_12'`).get()) {
        sqliteDb.exec(`UPDATE products SET artist_name = 'Raya Bhattacharjee'`);
        sqliteDb.exec(`INSERT INTO app_migrations (name) VALUES ('artist_raya_2026_12')`);
      }
    } catch (_) {}
    try { sqliteDb.exec(`CREATE TABLE IF NOT EXISTS banners (id INTEGER PRIMARY KEY AUTOINCREMENT, image TEXT NOT NULL, eyebrow TEXT, heading TEXT, subheading TEXT, cta_text TEXT, cta_link TEXT, active INTEGER DEFAULT 1, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE banners ADD COLUMN sort_order INTEGER DEFAULT 0`); } catch (_) {}
    try { sqliteDb.exec(`CREATE TABLE IF NOT EXISTS invoices (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_name TEXT NOT NULL, customer_phone TEXT, customer_address TEXT, shipping_name TEXT, shipping_phone TEXT, shipping_address TEXT, shipping_city TEXT, shipping_state TEXT, shipping_pincode TEXT, total REAL NOT NULL, discount_amount REAL DEFAULT 0, notes TEXT, created_by INTEGER, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE invoices ADD COLUMN shipping_name TEXT`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE invoices ADD COLUMN shipping_phone TEXT`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE invoices ADD COLUMN shipping_address TEXT`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE invoices ADD COLUMN shipping_city TEXT`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE invoices ADD COLUMN shipping_state TEXT`); } catch (_) {}
    try { sqliteDb.exec(`ALTER TABLE invoices ADD COLUMN shipping_pincode TEXT`); } catch (_) {}
    try { sqliteDb.exec(`CREATE TABLE IF NOT EXISTS invoice_items (id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_id INTEGER NOT NULL, product_id INTEGER, product_name TEXT NOT NULL, quantity INTEGER NOT NULL, unit_price REAL NOT NULL)`); } catch (_) {}
    try { sqliteDb.exec(`CREATE TABLE IF NOT EXISTS password_resets (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, token TEXT NOT NULL UNIQUE, expires_at DATETIME NOT NULL, used INTEGER DEFAULT 0)`); } catch (_) {}
    try { sqliteDb.exec(`CREATE TABLE IF NOT EXISTS category_discounts (category TEXT PRIMARY KEY, discount_pct REAL NOT NULL DEFAULT 0)`); } catch (_) {}
    try { sqliteDb.exec(`CREATE TABLE IF NOT EXISTS categories (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, parent_id INTEGER DEFAULT NULL, sort_order INTEGER DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`); } catch (_) {}
    try { sqliteDb.exec(`CREATE TABLE IF NOT EXISTS carts (session_id TEXT PRIMARY KEY, user_id INTEGER DEFAULT NULL, items TEXT NOT NULL DEFAULT '[]', updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)`); } catch (_) {}
    await seedDefaultCategories(sqliteDb, false);
  }
}

async function seedDefaultCategories(conn, isPostgres) {
  const defaults = [
    { name: 'Wearable Art', slug: 'wearable-art', parent: null, children: [
      { name: 'Earrings', slug: 'earrings' },
      { name: 'Fabric Painted Pendants', slug: 'pendants' },
      { name: 'Terracotta Jewellery', slug: 'terracotta' },
    ]},
    { name: 'Artisan Totes', slug: 'artisan-totes', parent: null, children: [
      { name: 'Embroidered Tote Bags', slug: 'embroidered' },
      { name: 'Hand Painted Tote Bags', slug: 'hand-painted' },
    ]},
    { name: 'Canvas Tales', slug: 'canvas-tales', parent: null, children: [
      { name: 'Mini Canvas Art', slug: 'mini-canvas' },
      { name: 'Scenic Mini Canvases', slug: 'scenic' },
      { name: 'Round MDF Paintings', slug: 'mdf' },
    ]},
    { name: 'Handmade Treasures', slug: 'handmade-treasures', parent: null, children: [
      { name: 'Hand Block Diaries', slug: 'diaries' },
      { name: 'Diary Keychains', slug: 'keychains' },
      { name: 'Handcrafted Photo Frames', slug: 'frames' },
      { name: 'Artistic Bookmarks', slug: 'bookmarks' },
    ]},
  ];

  const upsert = isPostgres
    ? (name, slug, parentId, order) =>
        conn.query(`INSERT INTO categories (name, slug, parent_id, sort_order) VALUES ($1,$2,$3,$4) ON CONFLICT(slug) DO NOTHING`, [name, slug, parentId, order])
    : (name, slug, parentId, order) => {
        try { conn.prepare(`INSERT OR IGNORE INTO categories (name, slug, parent_id, sort_order) VALUES (?,?,?,?)`).run(name, slug, parentId, order); } catch (_) {}
      };

  for (let i = 0; i < defaults.length; i++) {
    const group = defaults[i];
    await upsert(group.name, group.slug, null, i);

    let parentId = null;
    if (isPostgres) {
      const r = await conn.query(`SELECT id FROM categories WHERE slug=$1`, [group.slug]);
      parentId = r.rows[0]?.id ?? null;
    } else {
      const r = conn.prepare(`SELECT id FROM categories WHERE slug=?`).get(group.slug);
      parentId = r?.id ?? null;
    }

    for (let j = 0; j < group.children.length; j++) {
      const child = group.children[j];
      await upsert(child.name, child.slug, parentId, j);
    }
  }
}

// Unified query interface
const db = {
  // Returns all rows
  all: async (sql, params = []) => {
    if (isPostgres) {
      const pgSql = toPostgres(sql);
      const res = await pool.query(pgSql, params);
      return res.rows;
    }
    return sqliteDb.prepare(sql).all(...params);
  },
  // Returns single row
  get: async (sql, params = []) => {
    if (isPostgres) {
      const pgSql = toPostgres(sql);
      const res = await pool.query(pgSql, params);
      return res.rows[0] || null;
    }
    return sqliteDb.prepare(sql).get(...params) || null;
  },
  // Returns { lastInsertRowid, changes }
  run: async (sql, params = []) => {
    if (isPostgres) {
      let pgSql = toPostgres(sql);
      const isInsert = /^\s*INSERT/i.test(pgSql);
      const hasReturning = /RETURNING/i.test(pgSql);
      // Only append RETURNING id if the table likely has an id column (serial pk)
      // Skip for upserts on tables with non-id primary keys (e.g. category_discounts)
      const needsReturning = isInsert && !hasReturning && !/ON CONFLICT/i.test(pgSql);
      if (needsReturning) pgSql += ' RETURNING id';
      const res = await pool.query(pgSql, params);
      return { lastInsertRowid: needsReturning ? res.rows[0]?.id : null, changes: res.rowCount };
    }
    const result = sqliteDb.prepare(sql).run(...params);
    return { lastInsertRowid: result.lastInsertRowid, changes: result.changes };
  }
};

// Convert SQLite ? placeholders to PostgreSQL $1, $2...
function toPostgres(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

module.exports = { db, initDb, testConnection };
