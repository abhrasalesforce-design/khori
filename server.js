require('dotenv').config();
const express = require('express');
const compression = require('compression');
const session = require('express-session');
const flash = require('connect-flash');
const passport = require('passport');
const path = require('path');
const { initDb, testConnection } = require('./database');
const cookieParser = require('cookie-parser');
const { doubleCsrf } = require('csrf-csrf');

const app = express();

// Gzip all responses
app.use(compression());

// Send the bare domain to www (only takes effect once hathekhori.com points at Railway
// instead of GoDaddy's forwarding service, which refuses TLS 1.2 and gets reset by
// some corporate firewalls).
app.use((req, res, next) => {
  if ((req.hostname || '').toLowerCase() === 'hathekhori.com') {
    return res.redirect(301, 'https://www.hathekhori.com' + req.originalUrl);
  }
  next();
});

// Allow the site to be embedded in iframes (e.g. Scaler, external platforms)
app.use((req, res, next) => {
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', "frame-ancestors *");
  next();
});

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Static files — no cache for CSS/JS so updates show immediately, long cache for images
app.use('/images', express.static(path.join(__dirname, 'public/images'), { maxAge: '30d', immutable: true }));
// style.css is requested as style.css?v=<deploy time>, so each deploy gets a fresh URL and browsers can cache it long-term
app.use('/css', express.static(path.join(__dirname, 'public/css'), { maxAge: '30d', immutable: true, etag: true }));
app.use('/uploads', express.static(path.join(__dirname, 'public/uploads'), { maxAge: '30d', immutable: true }));
app.use(express.static(path.join(__dirname, 'public')));

// Make build version available to all views for cache-busting
app.locals.buildVersion = Date.now();

app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(cookieParser());

let sessionStore;
if (process.env.DATABASE_URL) {
  const pgSession = require('connect-pg-simple')(session);
  const { Pool } = require('pg');
  const pgPool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  sessionStore = new pgSession({ pool: pgPool, createTableIfMissing: true });
}

app.set('trust proxy', 1);
app.use(session({
  store: sessionStore,
  secret: process.env.SESSION_SECRET || 'khori_dev_secret',
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 1000 * 60 * 60 * 24,
    secure: process.env.NODE_ENV === 'production',
    sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax'
  }
}));
app.use(flash());
app.use(passport.initialize());

// Ensure every visitor has a session so CSRF token stays stable across requests
app.use((req, res, next) => {
  if (!req.session.initialized) {
    req.session.initialized = true;
  }
  next();
});

const isProduction = process.env.NODE_ENV === 'production';
const { generateCsrfToken, doubleCsrfProtection, validateRequest } = doubleCsrf({
  getSecret: () => process.env.SESSION_SECRET || 'khori_dev_secret',
  getSessionIdentifier: (req) => req.session?.id || req.sessionID || '',
  cookieName: isProduction ? '__Host-x-csrf-token' : 'x-csrf-token',
  cookieOptions: {
    secure: isProduction,
    sameSite: isProduction ? 'none' : 'lax',
    path: '/',
    httpOnly: true,
    maxAge: 1000 * 60 * 60 * 24, // 24 hours — same as session
  },
  getCsrfTokenFromRequest: (req) =>
    req.body?._csrf || req.headers['x-csrf-token'],
});

// Skip global CSRF check for multipart uploads — multer hasn't parsed the body yet
// so req.body._csrf is unavailable. Those routes verify CSRF manually after multer runs.
app.use((req, res, next) => {
  const isMultipart = (req.headers['content-type'] || '').startsWith('multipart/form-data');
  if (req.method === 'POST' && isMultipart) return next();
  doubleCsrfProtection(req, res, next);
});

// Make CSRF token available to all EJS views
// overwrite:false means the same token is reused for the session lifetime
// so a token baked into a form stays valid even after navigating to other pages
app.use((req, res, next) => {
  res.locals.csrfToken = generateCsrfToken(req, res, { overwrite: false });
  next();
});

// SEO: optimised image URLs, per-page titles/canonical/noindex, robots.txt (routes/seo.js)
{
  const seo = require('./routes/seo');
  app.locals.cdnImg = seo.cdnImg;
  app.locals.cdnSrcset = seo.cdnSrcset;
  app.locals.jsonLdScript = seo.jsonLdScript;
  app.use(seo.seoMiddleware);
  app.get('/robots.txt', seo.robotsTxt);
}

// Google Analytics e-commerce events queued in the session (see routes/analytics.js)
app.use(require('./routes/analytics').gaMiddleware);

// Navigation categories (from Admin → Manage categories) for the header menu
app.use(require('./routes/navCategories').navCategoriesMiddleware);

// Expose CSRF validator for routes that run multer before CSRF check
app.locals.validateCsrf = validateRequest;

// Load Google strategy (requires session to be set up first)
require('./routes/auth');

app.use('/', require('./routes/auth'));
app.use('/', require('./routes/products'));
app.use('/', require('./routes/cart'));
app.use('/', require('./routes/orders'));
app.use('/', require('./routes/wishlist'));
app.use('/admin', require('./routes/admin'));
app.use('/admin/invoices', require('./routes/invoices'));
app.use('/reviews', require('./routes/reviews'));
app.use('/', require('./routes/baskets'));

// Deployment check: which code version is running and whether email is configured
// (never exposes secret values).
const STARTED_AT = new Date().toISOString();
app.get('/version', (req, res) => {
  const mailer = require('./routes/mailer');
  res.set('Cache-Control', 'no-store').json({
    commit: (process.env.RAILWAY_GIT_COMMIT_SHA || '').slice(0, 7) || null,
    startedAt: STARTED_AT,
    emailConfigured: mailer.isConfigured(),
    emailSender: mailer.fromAddress('Hathekhori'),
  });
});

// Contact form — sends email via Resend SMTP
app.post('/contact', async (req, res) => {
  const { name, email, message } = req.body || {};
  if (!name || !email || !message) return res.status(400).json({ error: 'All fields required' });
  const { sendMail, isConfigured, escapeHtml } = require('./routes/mailer');
  if (!isConfigured()) {
    console.warn('[Email] RESEND_API_KEY not set — contact form email skipped.');
    return res.status(500).json({ error: 'Failed to send' });
  }
  try {
    await sendMail({
      label: 'Hathekhori Contact',
      to: 'contact.hathekhori@gmail.com',
      replyTo: email,
      subject: `Message from ${name} via hathekhori.com`,
      text: `Name: ${name}\nEmail: ${email}\n\n${message}`,
      html: `<p><strong>Name:</strong> ${escapeHtml(name)}</p><p><strong>Email:</strong> ${escapeHtml(email)}</p><hr><p>${escapeHtml(message).replace(/\n/g,'<br>')}</p>`
    });
    res.json({ ok: true });
  } catch (err) {
    console.error('Contact email failed:', err.message);
    res.status(500).json({ error: 'Failed to send' });
  }
});

// CSRF error handler
app.use((err, req, res, next) => {
  if (err.code === 'EBADCSRFTOKEN' || err.status === 403 || err.message?.toLowerCase().includes('csrf')) {
    console.error('[CSRF] Failed on', req.method, req.path, '— token mismatch');
    req.flash('error', 'Your session expired. Please try again.');
    const safeRedirect = req.path.includes('checkout') ? '/checkout' : '/';
    return res.redirect(safeRedirect);
  }
  next(err);
});

// Auto-generated sitemap for Google Search Console
app.get('/sitemap.xml', async (req, res) => {
  const { db } = require('./database');
  const base = 'https://www.hathekhori.com';
  const staticUrls = [
    { loc: '/', priority: '1.0', changefreq: 'daily' },
    { loc: '/about', priority: '0.7', changefreq: 'monthly' },
    { loc: '/collection/wearable-art', priority: '0.9', changefreq: 'weekly' },
    { loc: '/collection/artisan-totes', priority: '0.9', changefreq: 'weekly' },
    { loc: '/collection/canvas-tales', priority: '0.9', changefreq: 'weekly' },
    { loc: '/collection/handmade-treasures', priority: '0.9', changefreq: 'weekly' },
    { loc: '/baskets', priority: '0.8', changefreq: 'weekly' },
    ...Object.keys(require('./routes/baskets').BASKET_DEFS || {}).map(k => ({ loc: '/baskets/' + k, priority: '0.7', changefreq: 'weekly' })),
  ];
  // Add any collection created in Admin → Manage categories
  try {
    const parents = await db.all('SELECT slug FROM categories WHERE parent_id IS NULL ORDER BY sort_order, id');
    for (const c of parents) {
      const loc = '/collection/' + c.slug;
      if (!staticUrls.some(u => u.loc === loc)) staticUrls.push({ loc, priority: '0.9', changefreq: 'weekly' });
    }
  } catch (_) {}
  const products = await db.all('SELECT id, created_at FROM (SELECT * FROM products WHERE COALESCE(approved, 1) = 1) products ORDER BY id');
  const today = new Date().toISOString().split('T')[0];
  const urls = [
    ...staticUrls.map(u => `  <url>\n    <loc>${base}${u.loc}</loc>\n    <changefreq>${u.changefreq}</changefreq>\n    <priority>${u.priority}</priority>\n  </url>`),
    ...products.map(p => {
      const d = p.created_at ? new Date(p.created_at) : null;
      const lastmod = d && !isNaN(d) ? d.toISOString().split('T')[0] : today;
      return `  <url>\n    <loc>${base}/product/${p.id}</loc>\n    <lastmod>${lastmod}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>0.8</priority>\n  </url>`;
    }),
  ];
  res.setHeader('Content-Type', 'application/xml');
  res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>`);
});

const PORT = process.env.PORT || 3000;

async function start() {
  await testConnection();
  await initDb();
  await autoSeed();

  // Upload static images to Cloudinary if credentials are set
  if (process.env.CLOUDINARY_CLOUD_NAME) {
    const { uploadStaticImages } = require('./cloudinary');
    try {
      const staticUrls = await uploadStaticImages();
      // Make CDN URLs available in all EJS views as `cdn`
      app.locals.cdn = staticUrls;
      console.log(`[Cloudinary] ${Object.keys(staticUrls).length} static images on CDN`);
    } catch (err) {
      console.warn('[Cloudinary] Static upload failed, falling back to local:', err.message);
      app.locals.cdn = {};
    }
  } else {
    app.locals.cdn = {};
  }

  const mailer = require('./routes/mailer');
  console.log(`[Email] ${mailer.isConfigured() ? 'RESEND_API_KEY found' : 'RESEND_API_KEY NOT SET — emails disabled'}; sender: ${mailer.fromAddress('Hathekhori')}`);
  app.listen(PORT, () => console.log(`Khori running at http://localhost:${PORT}`));
}

async function autoSeed() {
  const { db } = require('./database');
  const bcrypt = require('bcrypt');

  // Only create admin if not exists
  const existingAdmin = await db.get('SELECT id FROM users WHERE email = ?', ['admin@khori.com']);
  if (!existingAdmin) {
    const hash = await bcrypt.hash('admin123', 10);
    await db.run(
      'INSERT INTO users (name, email, password, is_admin) VALUES (?, ?, ?, 1)',
      ['Admin', 'admin@khori.com', hash]
    );
    console.log('Admin account created: admin@khori.com / admin123');
  }

  // Seed default carousel slides if none exist yet
  const slideCount = await db.get('SELECT COUNT(*) as count FROM banners').catch(() => ({ count: 0 }));
  if (!slideCount || slideCount.count === 0) {
    const defaultSlides = [
      { image: '/images/mini-canvas.jpg', eyebrow: 'New Arrival', heading: 'Mini *Canvas* Art', subheading: 'Tiny masterpieces, big emotions. Each mini canvas is hand-painted by Indian artisans — perfect for gifting or adorning your space.', cta_text: 'Shop Decor', cta_link: '/collection/canvas-tales', sort_order: 0 },
      { image: '/images/totebags.jpg', eyebrow: 'Carry with Purpose', heading: 'Handcrafted *Tote* Bags', subheading: 'Block-printed, hand-stitched, and made to last — our tote bags are a statement of sustainable style rooted in Indian craft traditions.', cta_text: 'Shop Collection', cta_link: '/collection/artisan-totes', sort_order: 1 },
      { image: '/images/stationary.jpg', eyebrow: 'Curate & Gift', heading: 'Build Your Own *Gift Box*', subheading: 'Pick from our handcrafted stationery — notebooks, hand-painted pens, wax seals, and more — to create a gift box as unique as the person receiving it.', cta_text: 'Build Your Box', cta_link: '/collection/handmade-treasures', sort_order: 2 },
      { image: '/images/wearable-art-banner.png', eyebrow: 'Wear Your Story', heading: 'Wearable *Art*', subheading: 'Earrings, pendants and terracotta jewellery — each piece hand-crafted by artisans and painted with the spirit of Indian folk traditions. Art you can carry everywhere.', cta_text: 'Explore Wearable Art', cta_link: '/collection/wearable-art', sort_order: 3 },
    ];
    for (const s of defaultSlides) {
      await db.run(
        'INSERT INTO banners (image, eyebrow, heading, subheading, cta_text, cta_link, active, sort_order) VALUES (?, ?, ?, ?, ?, ?, 1, ?)',
        [s.image, s.eyebrow, s.heading, s.subheading, s.cta_text, s.cta_link, s.sort_order]
      );
    }
    console.log('Default carousel slides seeded.');
  }

  // Only seed products if database is completely empty
  const productCount = await db.get('SELECT COUNT(*) as count FROM (SELECT * FROM products WHERE COALESCE(approved, 1) = 1) products');
  if (productCount && productCount.count > 0) {
    console.log(`Skipping seed — ${productCount.count} products already exist.`);
    return;
  }

  const products = [
    ['Brass Wind Chime — Lotus', 'A delicately handcrafted brass wind chime inspired by the lotus flower. Each piece is individually cast and polished by artisans in West Bengal, producing a soft, resonant tone that fills any room with calm. Perfect for doorways, balconies, or as a centrepiece in a meditation corner.', 480, 15, 'decor', null],
    ['Hand-painted Terracotta Diya Set', 'A set of six terracotta diyas hand-painted with vibrant floral and paisley motifs in natural pigments. Fired in traditional earth kilns, these oil lamps carry the warmth of Bengali craft traditions. Ideal for festivals, daily puja, or home decor.', 320, 20, 'decor', 'Each diya: 6 cm diameter x 3 cm height'],
    ['Jute & Cane Storage Basket', 'Woven by hand using sustainably sourced jute and cane in a centuries-old interlocking pattern from Assam. Sturdy enough for everyday storage yet beautiful enough to display on a shelf. Comes with a removable cotton lining in a natural cream tone.', 750, 12, 'decor', '28 cm diameter x 22 cm height'],
    ['Madhubani Painted Wall Frame', 'A hand-painted Madhubani artwork on handmade cotton rag paper, mounted in a natural mango wood frame. The motif depicts the sacred fish — a traditional symbol of fertility and good fortune — rendered in vivid mineral pigments. Each piece is one of a kind.', 1200, 8, 'decor', 'Frame: 25 cm x 30 cm'],
    ['Carved Wooden Incense Holder', 'Turned on a lathe from seasoned sheesham wood and hand-carved with vine-and-leaf patterns. Holds standard incense sticks and cones, with a catch tray for ash. The natural oils in sheesham wood lend a warm, deep lustre that deepens with age.', 390, 18, 'decor', '22 cm x 5 cm x 4 cm'],
    ['Macrame Cotton Wall Hanging', 'Knotted by hand from unbleached natural cotton rope in a traditional diamond and fringe pattern. A single piece can transform a bare wall into a textured artisanal statement. Each knot is tied individually — no machines, no shortcuts.', 950, 10, 'textile', '45 cm wide x 70 cm long'],
    ['Beaded Jute Basket', 'An eco-friendly storage basket woven from thick jute twine and finished with rows of hand-stitched ceramic beads along the rim, glazed in soft earth tones — ivory, terracotta, and sage — that complement any interior palette.', 680, 14, 'basket', '24 cm diameter x 18 cm height'],
    ['Hand-block Print Tote Bag', 'Stitched from thick, undyed cotton canvas and stamped by hand with a vintage floral block-print design using natural indigo dye. Reinforced handles and an inner pocket make this as practical as it is beautiful.', 340, 25, 'textile', '38 cm x 42 cm, handle drop 28 cm'],
    ['Hand-painted Clay Pot', 'A rounded terracotta pot wheel-thrown from river clay and decorated with traditional geometric and floral motifs in iron oxide, white slip, and natural pigments. Suitable for small plants, as a pencil holder, or purely as a decorative object.', 460, 12, 'pottery', '14 cm diameter x 16 cm height'],
    ['Carved Wooden Coasters Set of 4', 'Four coasters cut from thick mango wood and hand-carved with a radiating sunflower pattern. Each coaster is slightly different, reflecting the natural grain of the wood. Finished with food-safe beeswax — no lacquer, no plastic coating.', 540, 10, 'woodwork', 'Each coaster: 10 cm diameter x 1.2 cm thick'],
  ];

  for (const [name, description, price, stock, category, dimension] of products) {
    await db.run(
      'INSERT INTO products (name, description, price, stock, category, image, dimension) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [name, description, price, stock, category, 'placeholder.jpg', dimension]
    );
  }
  console.log('Demo products seeded for first run.');
}

start().catch(err => {
  console.error('Startup failed:', err);
  process.exit(1);
});
