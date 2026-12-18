const express = require('express');
const router = express.Router();
const { db } = require('../database');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

// Always use memory storage — upload to Cloudinary or save to disk after
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }
});

// Verify CSRF token after multer has parsed the multipart body
function csrfAfterMulter(req, res, next) {
  const validate = req.app.locals.validateCsrf;
  if (!validate(req)) {
    return res.status(403).send('Invalid CSRF token.');
  }
  next();
}

async function saveImage(file) {
  if (!file) return 'placeholder.jpg';
  if (process.env.CLOUDINARY_CLOUD_NAME) {
    const { uploadBuffer } = require('../cloudinary');
    return await uploadBuffer(file.buffer, 'khori-products');
  } else {
    const uploadsDir = path.join(__dirname, '../public/uploads');
    if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
    const filename = Date.now() + path.extname(file.originalname);
    fs.writeFileSync(path.join(uploadsDir, filename), file.buffer);
    return filename;
  }
}

async function saveImages(files) {
  if (!files || files.length === 0) return [];
  const results = [];
  for (const file of files) {
    results.push(await saveImage(file));
  }
  return results;
}

function requireAdmin(req, res, next) {
  if (!req.session.user || !req.session.user.is_admin) return res.redirect('/login');
  next();
}

router.get('/', requireAdmin, async (req, res) => {
  const perPage = 10;
  const ordersPerPage = 10;
  const currentPage = Math.max(1, parseInt(req.query.page) || 1);
  const ordersPage  = Math.max(1, parseInt(req.query.opage) || 1);
  const offset = (currentPage - 1) * perPage;
  const ordersOffset = (ordersPage - 1) * ordersPerPage;
  const filterCategory = req.query.category || '';

  const allCategories = (await db.all('SELECT DISTINCT category FROM products ORDER BY category')).map(r => r.category);

  let countRow, products;
  if (filterCategory) {
    countRow = await db.get('SELECT COUNT(*) as total FROM products WHERE category = ?', [filterCategory]);
    products = await db.all('SELECT * FROM products WHERE category = ? ORDER BY created_at DESC LIMIT ? OFFSET ?', [filterCategory, perPage, offset]);
  } else {
    countRow = await db.get('SELECT COUNT(*) as total FROM products');
    products = await db.all('SELECT * FROM products ORDER BY created_at DESC LIMIT ? OFFSET ?', [perPage, offset]);
  }

  const totalProducts = countRow ? countRow.total : 0;
  const totalPages = Math.ceil(totalProducts / perPage);

  const ordersCountRow = await db.get('SELECT COUNT(*) as total FROM orders');
  const totalOrders = ordersCountRow ? ordersCountRow.total : 0;
  const totalOrderPages = Math.ceil(totalOrders / ordersPerPage);
  const orders = await db.all(
    'SELECT o.*, u.name AS user_name FROM orders o LEFT JOIN users u ON o.user_id = u.id ORDER BY o.created_at DESC LIMIT ? OFFSET ?',
    [ordersPerPage, ordersOffset]
  );

  const allProductsCount = (await db.get('SELECT COUNT(*) as total FROM products')).total;
  const allOrdersRevenue = await db.all('SELECT total, status FROM orders');
  const abandonedCarts = await db.all('SELECT * FROM carts ORDER BY updated_at DESC');
  const abandonedCartCount = abandonedCarts.length;

  // Tally which products appear most in abandoned carts
  const productFreq = {};
  for (const cart of abandonedCarts) {
    let items = [];
    try { items = JSON.parse(cart.items); } catch (_) {}
    for (const item of items) {
      productFreq[item.id] = (productFreq[item.id] || 0) + item.quantity;
    }
  }
  const topAbandonedIds = Object.entries(productFreq)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([id, qty]) => ({ id: parseInt(id), qty }));
  const topAbandonedProducts = await Promise.all(
    topAbandonedIds.map(async ({ id, qty }) => {
      const p = await db.get('SELECT id, name, price, image FROM products WHERE id = ?', [id]);
      return p ? { ...p, qty } : null;
    })
  ).then(r => r.filter(Boolean));

  const stats = {
    totalProducts: allProductsCount,
    totalOrders,
    totalRevenue: allOrdersRevenue.filter(o => ['paid','shipped','delivered'].includes(o.status)).reduce((s, o) => s + o.total, 0),
    pendingOrders: allOrdersRevenue.filter(o => o.status === 'payment_pending' || o.status === 'pending').length
  };

  const banner = await db.get('SELECT * FROM banners WHERE active = 1 ORDER BY created_at DESC LIMIT 1');
  const flashMsg = req.flash('error')[0] || null;
  const pendingApprovals = Number((await db.get("SELECT COUNT(*) AS n FROM products WHERE approval_status = 'pending'")).n);
  res.render('admin/dashboard', {
    pendingApprovals,
    products, orders, stats, user: req.session.user,
    currentPage, totalPages, flashMsg, allCategories, filterCategory,
    ordersPage, totalOrderPages, banner,
    abandonedCartCount, topAbandonedProducts
  });
});

// ===== Carousel / Banner routes =====

router.get('/carousel', requireAdmin, async (req, res) => {
  const slides = await db.all('SELECT * FROM banners ORDER BY sort_order ASC, id ASC');
  res.render('admin/carousel', {
    slides,
    user: req.session.user,
    flashMsg: req.flash('error')[0] || null
  });
});

// Add new slide
router.get('/carousel/new', requireAdmin, (req, res) => {
  res.render('admin/carousel-form', { slide: null, user: req.session.user, error: req.flash('error') });
});

router.post('/carousel/new', requireAdmin, upload.single('bannerImage'), csrfAfterMulter, async (req, res) => {
  try {
    const { eyebrow, heading, subheading, cta_text, cta_link, active } = req.body;
    if (!req.file) {
      req.flash('error', 'Slide image is required.');
      return res.redirect('/admin/carousel/new');
    }
    const image = await saveImage(req.file);
    const maxOrder = await db.get('SELECT MAX(sort_order) as m FROM banners');
    const sortOrder = (maxOrder?.m ?? -1) + 1;
    await db.run(
      'INSERT INTO banners (image, eyebrow, heading, subheading, cta_text, cta_link, active, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [image, eyebrow || null, heading || null, subheading || null, cta_text || null, cta_link || null, active === '1' ? 1 : 0, sortOrder]
    );
    req.flash('error', '✓ Slide added.');
    res.redirect('/admin/carousel');
  } catch (err) {
    console.error('Carousel add error:', err);
    req.flash('error', 'Failed to add slide: ' + err.message);
    res.redirect('/admin/carousel/new');
  }
});

// Edit slide
router.get('/carousel/edit/:id', requireAdmin, async (req, res) => {
  const slide = await db.get('SELECT * FROM banners WHERE id = ?', [req.params.id]);
  if (!slide) return res.redirect('/admin/carousel');
  res.render('admin/carousel-form', { slide, user: req.session.user, error: req.flash('error') });
});

router.post('/carousel/edit/:id', requireAdmin, upload.single('bannerImage'), csrfAfterMulter, async (req, res) => {
  try {
    const { eyebrow, heading, subheading, cta_text, cta_link, active, sort_order } = req.body;
    const slide = await db.get('SELECT * FROM banners WHERE id = ?', [req.params.id]);
    if (!slide) return res.redirect('/admin/carousel');
    const image = req.file ? await saveImage(req.file) : slide.image;
    await db.run(
      'UPDATE banners SET image=?, eyebrow=?, heading=?, subheading=?, cta_text=?, cta_link=?, active=?, sort_order=? WHERE id=?',
      [image, eyebrow || null, heading || null, subheading || null, cta_text || null, cta_link || null, active === '1' ? 1 : 0, parseInt(sort_order) || 0, req.params.id]
    );
    req.flash('error', '✓ Slide updated.');
    res.redirect('/admin/carousel');
  } catch (err) {
    console.error('Carousel edit error:', err);
    req.flash('error', 'Failed to update slide: ' + err.message);
    res.redirect('/admin/carousel/edit/' + req.params.id);
  }
});

// Delete slide
router.post('/carousel/delete/:id', requireAdmin, async (req, res) => {
  await db.run('DELETE FROM banners WHERE id = ?', [req.params.id]);
  req.flash('error', '✓ Slide deleted.');
  res.redirect('/admin/carousel');
});

// Legacy — keep old banner/new working, redirect to new carousel
router.get('/banner/new', requireAdmin, (req, res) => res.redirect('/admin/carousel/new'));
router.post('/banner/clear', requireAdmin, async (req, res) => {
  await db.run('UPDATE banners SET active = 0');
  req.flash('error', '✓ All slides hidden.');
  res.redirect('/admin');
});

// ===== Clear all orders =====
router.post('/orders/clear', requireAdmin, async (req, res) => {
  await db.run('DELETE FROM order_items');
  await db.run('DELETE FROM orders');
  req.flash('error', '✓ All orders cleared.');
  res.redirect('/admin');
});

async function getProductSuggestions() {
  const rows = await db.all('SELECT description, material, origin, craft_type, care_instructions FROM products');
  const uniq = (field) => [...new Set(rows.map(r => r[field]).filter(Boolean))];
  return {
    descriptions:  uniq('description'),
    materials:     uniq('material'),
    origins:       uniq('origin'),
    craftTypes:    uniq('craft_type'),
    careInstructions: uniq('care_instructions'),
  };
}

async function getCategoryTree() {
  const all = await db.all('SELECT * FROM categories ORDER BY sort_order');
  const parents = all.filter(c => !c.parent_id);
  return parents.map(p => ({ ...p, children: all.filter(c => c.parent_id === p.id) }));
}

router.get('/products/new', requireAdmin, async (req, res) => {
  const suggestions = await getProductSuggestions();
  const categoryTree = await getCategoryTree();
  res.render('admin/product-form', { product: null, error: req.flash('error'), user: req.session.user, suggestions, categoryTree });
});

router.post('/products/new', requireAdmin, upload.array('images', 10), csrfAfterMulter, async (req, res) => {
  try {
    const { name, description, price, stock, category, dim_l, dim_b, dim_h, material, care_instructions, origin, craft_type } = req.body;
    const dimension = (dim_l && dim_b && dim_h) ? `${dim_l.trim()} × ${dim_b.trim()} × ${dim_h.trim()}` : null;
    if (!name || !price) {
      req.flash('error', 'Name and price are required.');
      return res.redirect('/admin/products/new');
    }
    const uploadedImages = await saveImages(req.files);
    const image = uploadedImages[0] || 'placeholder.jpg';
    const images = uploadedImages.length > 0 ? JSON.stringify(uploadedImages) : null;
    await db.run(
      'INSERT INTO products (name, description, price, stock, image, images, category, dimension, material, care_instructions, origin, craft_type, artist_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [name, description, parseFloat(price), parseInt(stock) || 0, image, images, category || 'general', dimension || null, material || null, care_instructions || null, origin || null, craft_type || null, (req.body.artist_name || '').trim() || null]
    );
    res.redirect('/admin');
  } catch (err) {
    console.error('Add product error:', err);
    req.flash('error', 'Failed to save product. Please try again.');
    res.redirect('/admin/products/new');
  }
});

router.get('/products/edit/:id', requireAdmin, async (req, res) => {
  const product = await db.get('SELECT * FROM products WHERE id = ?', [req.params.id]);
  if (!product) return res.redirect('/admin');
  const suggestions = await getProductSuggestions();
  const categoryTree = await getCategoryTree();
  res.render('admin/product-form', { product, error: req.flash('error'), user: req.session.user, suggestions, categoryTree });
});

router.post('/products/edit/:id', requireAdmin, upload.array('images', 10), csrfAfterMulter, async (req, res) => {
  try {
    const { name, description, price, stock, category, dim_l, dim_b, dim_h, material, care_instructions, origin, craft_type } = req.body;
    const dimension = (dim_l && dim_b && dim_h) ? `${dim_l.trim()} × ${dim_b.trim()} × ${dim_h.trim()}` : null;
    const product = await db.get('SELECT * FROM products WHERE id = ?', [req.params.id]);
    if (!product) return res.redirect('/admin');

    let image = product.image;
    let images = product.images || null;

    if (req.files && req.files.length > 0) {
      const uploadedImages = await saveImages(req.files);
      image = uploadedImages[0];
      images = JSON.stringify(uploadedImages);
    }

    await db.run(
      'UPDATE products SET name=?, description=?, price=?, stock=?, image=?, images=?, category=?, dimension=?, material=?, care_instructions=?, origin=?, craft_type=?, artist_name=? WHERE id=?',
      [name, description, parseFloat(price), parseInt(stock) || 0, image, images, category || 'general', dimension || null, material || null, care_instructions || null, origin || null, craft_type || null, (req.body.artist_name || '').trim() || null, req.params.id]
    );
    res.redirect('/admin');
  } catch (err) {
    console.error('Edit product error:', err);
    req.flash('error', 'Failed to update product. Please try again.');
    res.redirect('/admin/products/edit/' + req.params.id);
  }
});

router.post('/products/delete/:id', requireAdmin, async (req, res) => {
  await db.run('DELETE FROM products WHERE id = ?', [req.params.id]);

  // Send the admin back to the page/filter they were on, so they can keep deleting.
  const perPage = 10;
  const category = typeof req.body.category === 'string' ? req.body.category : '';
  let page = Math.max(1, parseInt(req.body.page) || 1);
  const opage = Math.max(1, parseInt(req.body.opage) || 1);

  const countRow = category
    ? await db.get('SELECT COUNT(*) as total FROM products WHERE category = ?', [category])
    : await db.get('SELECT COUNT(*) as total FROM products');
  const totalPages = Math.max(1, Math.ceil((countRow ? countRow.total : 0) / perPage));
  if (page > totalPages) page = totalPages; // last item on the page was deleted

  const params = new URLSearchParams();
  if (page > 1) params.set('page', page);
  if (opage > 1) params.set('opage', opage);
  if (category) params.set('category', category);
  const qs = params.toString();
  res.redirect('/admin' + (qs ? '?' + qs : '') + '#products');
});

router.post('/generate-description', requireAdmin, upload.single('image'), csrfAfterMulter, async (req, res) => {
  try {
    const { GoogleGenerativeAI } = require('@google/generative-ai');
    const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
    const model = genAI.getGenerativeModel({ model: 'gemini-1.5-flash-latest' });

    const { name, category, material, origin, craft_type } = req.body;
    const details = [
      name && `Product: ${name}`,
      category && `Category: ${category}`,
      material && `Material: ${material}`,
      origin && `Origin: ${origin}`,
      craft_type && `Craft type: ${craft_type}`,
    ].filter(Boolean).join('\n');

    const prompt = `Write a warm, compelling 2–3 sentence product description for an Indian handmade crafts store called Hathekhori. Use the details below. Focus on the craft, the material, and the story behind it. Do not use bullet points.\n\n${details}`;

    const validImageTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
    const hasValidImage = req.file && validImageTypes.includes(req.file.mimetype);

    const parts = hasValidImage
      ? [{ inlineData: { mimeType: req.file.mimetype, data: req.file.buffer.toString('base64') } }, { text: prompt }]
      : [{ text: prompt }];

    const result = await model.generateContent(parts);
    const text = result.response.text().trim();
    res.json({ description: text });
  } catch (err) {
    console.error('Generate description error:', err.message);
    res.status(500).json({ error: err.message || 'Failed to generate description.' });
  }
});

router.get('/orders/:id', requireAdmin, async (req, res) => {
  const order = await db.get(
    'SELECT o.*, u.name AS user_name FROM orders o LEFT JOIN users u ON o.user_id = u.id WHERE o.id = ?',
    [req.params.id]
  );
  if (!order) return res.redirect('/admin');
  const items = await db.all(
    'SELECT oi.*, p.name AS product_name, p.image, p.images FROM order_items oi LEFT JOIN products p ON oi.product_id = p.id WHERE oi.order_id = ?',
    [order.id]
  );
  res.render('admin/order-detail', { order, items, user: req.session.user, flashMsg: req.flash('error')[0] || null });
});

router.post('/orders/status/:id', requireAdmin, async (req, res) => {
  const { status } = req.body;
  const ref = req.get('Referer') || '/admin';
  await db.run('UPDATE orders SET status = ? WHERE id = ?', [status, req.params.id]);
  if (status === 'delivered') {
    // Ask the customer for a review (once per order; runs after the redirect)
    const { sendReviewRequest } = require('./reviewRequests');
    sendReviewRequest(req.params.id)
      .then(r => r.sent && console.log(`[Reviews] Review request emailed for order #${req.params.id}`))
      .catch(err => console.error(`[Reviews] Review request for order #${req.params.id} failed:`, err.message));
  }
  res.redirect(ref);
});

// Send (or re-send) the "How was your order?" email for one delivered order
router.post('/orders/:id/review-request', requireAdmin, async (req, res) => {
  const { sendReviewRequest } = require('./reviewRequests');
  try {
    const r = await sendReviewRequest(req.params.id, { force: true });
    req.flash('error', r.sent ? '✓ Review request email sent to the customer.' : `✗ Not sent: ${r.reason}.`);
  } catch (err) {
    req.flash('error', `✗ Review request failed: ${err.message}`);
  }
  res.redirect('/admin/orders/' + req.params.id);
});

// Email every delivered order that hasn't been asked yet (for orders delivered before this feature)
router.post('/reviews/request-all', requireAdmin, async (req, res) => {
  const { sendReviewRequest } = require('./reviewRequests');
  const pending = await db.all(
    "SELECT id FROM orders WHERE status = 'delivered' AND review_request_sent_at IS NULL AND email IS NOT NULL AND email != '' ORDER BY id");
  let sent = 0; const failed = [];
  for (const o of pending) {
    try { (await sendReviewRequest(o.id)).sent ? sent++ : null; }
    catch (err) { failed.push(`#${o.id}`); console.error(`[Reviews] request for #${o.id} failed:`, err.message); }
  }
  req.flash('error', failed.length
    ? `✗ Sent ${sent} review request${sent === 1 ? '' : 's'}; failed for orders ${failed.join(', ')} (see logs).`
    : `✓ Sent ${sent} review request email${sent === 1 ? '' : 's'}.`);
  res.redirect('/admin/reviews');
});

// ===== Bulk Export =====
router.get('/products/export', requireAdmin, async (req, res) => {
  const XLSX = require('xlsx');
  const products = await db.all('SELECT id, name, price, stock, category, description, material, origin, craft_type, care_instructions, artist_name FROM products ORDER BY id');
  sendProductsSheet(res, products, 'khori-products.xlsx');
});

// Shared Excel export (admin: all products; contributors: their own)
function sendProductsSheet(res, products, filename) {
  const XLSX = require('xlsx');
  const rows = products.map(p => ({
    ID: p.id,
    Name: p.name,
    Price: p.price,
    Stock: p.stock,
    Category: p.category,
    Description: p.description || '',
    Material: p.material || '',
    Origin: p.origin || '',
    'Craft Type': p.craft_type || '',
    'Care Instructions': p.care_instructions || '',
    'Artist Name': p.artist_name || '',
  }));
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(rows);
  // Column widths
  ws['!cols'] = [{ wch: 6 }, { wch: 30 }, { wch: 10 }, { wch: 8 }, { wch: 20 }, { wch: 40 }, { wch: 20 }, { wch: 20 }, { wch: 20 }, { wch: 30 }, { wch: 24 }];
  XLSX.utils.book_append_sheet(wb, ws, 'Products');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buf);
}

// Reads one spreadsheet row. artist_name is undefined when the sheet has no
// "Artist Name" column (older files), so existing values are left alone.
function parseProductRow(row) {
  const str = k => (row[k] || '').toString().trim();
  const price = parseFloat(row['Price']), stock = parseInt(row['Stock']);
  return {
    id: row['ID'], name: str('Name'), price: isNaN(price) ? 0 : price, stock: isNaN(stock) ? 0 : stock,
    category: str('Category') || 'general', description: str('Description'), material: str('Material'), origin: str('Origin'),
    craft_type: str('Craft Type'), care_instructions: str('Care Instructions'),
    artist_name: Object.prototype.hasOwnProperty.call(row, 'Artist Name') ? (str('Artist Name') || null) : undefined,
  };
}

// ===== PDF downloads (catalogue + Create Your Basket) =====
function sendPdf(builder, name) {
  return async (req, res) => {
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${name}-${stamp}.pdf"`);
    try {
      await builder(res);
    } catch (err) {
      console.error('PDF generation error:', err);
      if (!res.headersSent) res.status(500).send('Could not generate PDF.');
      else res.end();
    }
  };
}
const { buildCatalogue, buildBaskets } = require('./catalogPdf');
// ===== Reviews moderation =====
router.get('/reviews', requireAdmin, async (req, res) => {
  const reviews = await db.all(`
    SELECT r.*, p.name AS product_name, COALESCE(u.name, r.reviewer_name || ' (guest)') AS user_name, u.email AS user_email
    FROM reviews r
    LEFT JOIN products p ON p.id = r.product_id
    LEFT JOIN users u ON u.id = r.user_id
    ORDER BY r.created_at DESC, r.id DESC`);
  const visible = reviews.filter(r => !r.hidden);
  const stats = {
    total: reviews.length,
    hidden: reviews.length - visible.length,
    avg: reviews.length ? reviews.reduce((s, r) => s + r.rating, 0) / reviews.length : 0,
  };
  const unasked = (await db.get(
    "SELECT COUNT(*) AS n FROM orders WHERE status = 'delivered' AND review_request_sent_at IS NULL AND email IS NOT NULL AND email != ''")).n;
  res.render('admin/reviews', { reviews, stats, unasked: Number(unasked), user: req.session.user, flashMsg: req.flash('error')[0] || null });
});

router.post('/reviews/:id/toggle', requireAdmin, async (req, res) => {
  const r = await db.get('SELECT id, hidden FROM reviews WHERE id = ?', [req.params.id]);
  if (r) {
    await db.run('UPDATE reviews SET hidden = ? WHERE id = ?', [r.hidden ? 0 : 1, r.id]);
    req.flash('error', r.hidden ? '✓ Review is visible on the website again.' : '✓ Review hidden from the website.');
  }
  res.redirect('/admin/reviews');
});

router.post('/reviews/:id/delete', requireAdmin, async (req, res) => {
  await db.run('DELETE FROM reviews WHERE id = ?', [req.params.id]);
  req.flash('error', '✓ Review deleted.');
  res.redirect('/admin/reviews');
});

// ===== Email diagnostics: send a test email to the shop inbox =====
router.post('/email-test', requireAdmin, async (req, res) => {
  const { sendMail, isConfigured, fromAddress } = require('./mailer');
  const from = fromAddress('Hathekhori');
  if (!isConfigured()) {
    req.flash('error', '✗ Email test: RESEND_API_KEY is not set on this deployment. Add it in Railway → your web service → Variables, then deploy.');
    return res.redirect('/admin');
  }
  try {
    await sendMail({
      label: 'Hathekhori',
      to: 'contact.hathekhori@gmail.com',
      subject: 'Hathekhori test email',
      text: `This is a test email from your website.\n\nSender: ${from}\nSent: ${new Date().toISOString()}`,
    });
    req.flash('error', `✓ Test email sent from ${from} to contact.hathekhori@gmail.com. Password reset emails will use the same sender.`);
  } catch (err) {
    console.error('[Email test] failed:', err.message);
    req.flash('error', `✗ Email test failed (sender ${from}): ${err.message}`);
  }
  res.redirect('/admin');
});

router.get('/pdf/catalogue', requireAdmin, sendPdf(buildCatalogue, 'Hathekhori-Product-Catalogue'));
router.get('/pdf/baskets', requireAdmin, sendPdf(buildBaskets, 'Hathekhori-Create-Your-Basket'));

// ===== Bulk Import =====
router.post('/products/import', requireAdmin, upload.single('bulkFile'), csrfAfterMulter, async (req, res) => {
  try {
    const XLSX = require('xlsx');
    const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws);

    let updated = 0, added = 0, skipped = 0;
    for (const row of rows) {
      const id = row['ID'];
      const name = (row['Name'] || '').toString().trim();
      const price = parseFloat(row['Price']);
      const stock = parseInt(row['Stock']);
      const category = (row['Category'] || '').toString().trim();
      const description = (row['Description'] || '').toString().trim();
      const material = (row['Material'] || '').toString().trim();
      const origin = (row['Origin'] || '').toString().trim();
      const craft_type = (row['Craft Type'] || '').toString().trim();
      const care_instructions = (row['Care Instructions'] || '').toString().trim();

      if (!name) { skipped++; continue; }

      if (id) {
        const existing = await db.get('SELECT id FROM products WHERE id = ?', [id]);
        if (existing) {
          await db.run(
            'UPDATE products SET name=?, price=?, stock=?, category=?, description=?, material=?, origin=?, craft_type=?, care_instructions=? WHERE id=?',
            [name, isNaN(price) ? 0 : price, isNaN(stock) ? 0 : stock, category || 'general', description, material, origin, craft_type, care_instructions, id]
          );
          const a = parseProductRow(row).artist_name;
          if (a !== undefined) await db.run('UPDATE products SET artist_name = ? WHERE id = ?', [a, id]);
          updated++;
          continue;
        }
      }
      // New row — insert
      await db.run(
        'INSERT INTO products (name, price, stock, category, description, material, origin, craft_type, care_instructions, image, artist_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [name, isNaN(price) ? 0 : price, isNaN(stock) ? 0 : stock, category || 'general', description, material, origin, craft_type, care_instructions, 'placeholder.jpg', parseProductRow(row).artist_name ?? null]
      );
      added++;
    }
    req.flash('error', `✓ Import done — ${updated} updated, ${added} added, ${skipped} skipped.`);
  } catch (err) {
    console.error('Bulk import error:', err);
    req.flash('error', 'Import failed: ' + err.message);
  }
  res.redirect('/admin');
});


// ── Category Discounts ────────────────────────────────────────────────────
router.get('/discounts', requireAdmin, async (req, res) => {
  try {
    // Ensure table exists (in case migration hasn't run yet on this environment)
    await db.run('CREATE TABLE IF NOT EXISTS category_discounts (category TEXT PRIMARY KEY, discount_pct REAL NOT NULL DEFAULT 0)');
    const allCategories = (await db.all('SELECT DISTINCT category FROM products ORDER BY category')).map(r => r.category);
    const discountRows = await db.all('SELECT category, discount_pct FROM category_discounts');
    const discountMap = {};
    for (const r of discountRows) discountMap[r.category] = r.discount_pct;
    res.render('admin/discounts', {
      allCategories,
      discountMap,
      globalDiscount: discountMap['__all__'] ?? '',
      flashMsg: req.flash('error')[0] || null,
      user: req.session.user
    });
  } catch (err) {
    console.error('[Discounts] Load error:', err.message);
    res.status(500).send('Error loading discounts: ' + err.message);
  }
});

router.post('/discounts', requireAdmin, async (req, res) => {
  try {
    const { global_discount, ...categoryDiscounts } = req.body;

    if (global_discount !== undefined && global_discount !== '') {
      const pct = parseFloat(global_discount);
      if (isNaN(pct) || pct < 0 || pct > 100) {
        req.flash('error', 'Invalid discount percentage.');
        return res.redirect('/admin/discounts');
      }
      await db.run(
        'INSERT INTO category_discounts (category, discount_pct) VALUES (?, ?) ON CONFLICT(category) DO UPDATE SET discount_pct = excluded.discount_pct',
        ['__all__', pct]
      );
      await db.run("DELETE FROM category_discounts WHERE category != '__all__'");
    } else {
      await db.run("DELETE FROM category_discounts WHERE category = '__all__'");
      for (const [cat, val] of Object.entries(categoryDiscounts)) {
        if (!cat.startsWith('cat_')) continue;
        const category = cat.slice(4);
        const pct = parseFloat(val);
        if (isNaN(pct) || pct < 0 || pct > 100) continue;
        if (pct === 0) {
          await db.run('DELETE FROM category_discounts WHERE category = ?', [category]);
        } else {
          await db.run(
            'INSERT INTO category_discounts (category, discount_pct) VALUES (?, ?) ON CONFLICT(category) DO UPDATE SET discount_pct = excluded.discount_pct',
            [category, pct]
          );
        }
      }
    }

    req.flash('error', 'Discounts saved.');
    res.redirect('/admin/discounts');
  } catch (err) {
    console.error('[Discounts] Save error:', err.message);
    req.flash('error', 'Error saving discounts: ' + err.message);
    res.redirect('/admin/discounts');
  }
});

// ── Categories ──────────────────────────────────────────────────────────────

router.get('/categories', requireAdmin, async (req, res) => {
  const categories = await db.all(`
    SELECT c.*, p.name AS parent_name
    FROM categories c
    LEFT JOIN categories p ON c.parent_id = p.id
    ORDER BY COALESCE(c.parent_id, c.id), c.parent_id IS NOT NULL, c.sort_order
  `);
  res.render('admin/categories', {
    categories,
    user: req.session.user,
    flashMsg: req.flash('error')[0] || null
  });
});

router.get('/categories/new', requireAdmin, async (req, res) => {
  const parents = await db.all('SELECT id, name, slug FROM categories WHERE parent_id IS NULL ORDER BY sort_order');
  res.render('admin/category-form', {
    category: null,
    parents,
    user: req.session.user,
    error: req.flash('error')[0] || null
  });
});

// Refresh the site menu after any category add/edit/delete
router.post(/^\/categories\//, (req, res, next) => {
  res.on('finish', require('./navCategories').clearNavCache);
  next();
});

router.post('/categories/new', requireAdmin, async (req, res) => {
  try {
    const { name, slug, parent_id, sort_order } = req.body;
    if (!name || !slug) {
      req.flash('error', 'Name and slug are required.');
      return res.redirect('/admin/categories/new');
    }
    const cleanSlug = slug.trim().toLowerCase().replace(/[^a-z0-9-]/g, '-');
    await db.run(
      'INSERT INTO categories (name, slug, parent_id, sort_order) VALUES (?, ?, ?, ?)',
      [name.trim(), cleanSlug, parent_id || null, parseInt(sort_order) || 0]
    );
    req.flash('error', '✓ Category created.');
    res.redirect('/admin/categories');
  } catch (err) {
    req.flash('error', err.message.includes('UNIQUE') ? 'Slug already exists.' : 'Failed: ' + err.message);
    res.redirect('/admin/categories/new');
  }
});

router.get('/categories/edit/:id', requireAdmin, async (req, res) => {
  const category = await db.get('SELECT * FROM categories WHERE id = ?', [req.params.id]);
  if (!category) return res.redirect('/admin/categories');
  const parents = await db.all('SELECT id, name, slug FROM categories WHERE parent_id IS NULL AND id != ? ORDER BY sort_order', [req.params.id]);
  res.render('admin/category-form', {
    category,
    parents,
    user: req.session.user,
    error: req.flash('error')[0] || null
  });
});

router.post('/categories/edit/:id', requireAdmin, async (req, res) => {
  try {
    const { name, slug, parent_id, sort_order } = req.body;
    if (!name || !slug) {
      req.flash('error', 'Name and slug are required.');
      return res.redirect('/admin/categories/edit/' + req.params.id);
    }
    const cleanSlug = slug.trim().toLowerCase().replace(/[^a-z0-9-]/g, '-');
    await db.run(
      'UPDATE categories SET name=?, slug=?, parent_id=?, sort_order=? WHERE id=?',
      [name.trim(), cleanSlug, parent_id || null, parseInt(sort_order) || 0, req.params.id]
    );
    req.flash('error', '✓ Category updated.');
    res.redirect('/admin/categories');
  } catch (err) {
    req.flash('error', err.message.includes('UNIQUE') ? 'Slug already exists.' : 'Failed: ' + err.message);
    res.redirect('/admin/categories/edit/' + req.params.id);
  }
});

router.post('/categories/delete/:id', requireAdmin, async (req, res) => {
  const inUse = await db.get('SELECT COUNT(*) as n FROM products WHERE category = (SELECT slug FROM categories WHERE id = ?)', [req.params.id]);
  const hasChildren = await db.get('SELECT COUNT(*) as n FROM categories WHERE parent_id = ?', [req.params.id]);
  if ((inUse && inUse.n > 0) || (hasChildren && hasChildren.n > 0)) {
    req.flash('error', 'Cannot delete: category has products or subcategories assigned to it.');
    return res.redirect('/admin/categories');
  }
  await db.run('DELETE FROM categories WHERE id = ?', [req.params.id]);
  req.flash('error', '✓ Category deleted.');
  res.redirect('/admin/categories');
});


// ===================== Individual contributors =====================
// Contributors (users.role = 'contributor') list their own products, which stay
// hidden (approved = 0) until the shop admin approves them. They only ever see
// their own products and the orders that include them.
const OWNER_EMAIL = 'contact.hathekhori@gmail.com';
const SITE_URL = 'https://www.hathekhori.com';

function requireContributor(req, res, next) {
  const u = req.session.user;
  if (!u) return res.redirect('/login');
  if (u.role !== 'contributor') return res.redirect(u.is_admin ? '/admin' : '/');
  next();
}

const esc = v => require('./mailer').escapeHtml(v);

function notify(to, subject, html) {
  const { sendMail, isConfigured } = require('./mailer');
  if (!isConfigured() || !to) return;
  sendMail({ label: 'Hathekhori', to, subject, html, text: html.replace(/<[^>]+>/g, '') })
    .catch(err => console.error('[Contributors] email failed:', err.message));
}

function productFields(body) {
  const { name, description, price, stock, category, dim_l, dim_b, dim_h, material, care_instructions, origin, craft_type } = body;
  return {
    name, description, price: parseFloat(price), stock: parseInt(stock) || 0, category: category || 'general',
    dimension: (dim_l && dim_b && dim_h) ? `${dim_l.trim()} × ${dim_b.trim()} × ${dim_h.trim()}` : null,
    material: material || null, care_instructions: care_instructions || null, origin: origin || null, craft_type: craft_type || null,
    artist_name: (body.artist_name || '').trim() || null,
  };
}

async function ownProduct(req) {
  return db.get('SELECT * FROM products WHERE id = ? AND seller_id = ?', [req.params.id, req.session.user.id]);
}

// --- Contributor: dashboard (own products + purchases of them) ---
router.get('/my', requireContributor, async (req, res) => {
  const uid = req.session.user.id;
  const products = await db.all('SELECT * FROM products WHERE seller_id = ? ORDER BY id DESC', [uid]);
  const rows = await db.all(`
    SELECT o.id AS order_id, o.created_at, o.status, o.name, o.phone, o.email, o.address, o.city, o.zip, o.country,
           oi.quantity, oi.price, p.id AS product_id, p.name AS product_name
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id
    JOIN products p ON p.id = oi.product_id
    WHERE p.seller_id = ? AND o.status NOT IN ('payment_pending')
    ORDER BY o.id DESC`, [uid]);
  const orders = [];
  for (const r of rows) {
    let o = orders.find(x => x.id === r.order_id);
    if (!o) orders.push(o = { id: r.order_id, created_at: r.created_at, status: r.status, name: r.name, phone: r.phone, email: r.email,
      address: [r.address, r.city, r.zip, r.country].filter(Boolean).join(', '), items: [], total: 0 });
    o.items.push({ id: r.product_id, name: r.product_name, quantity: r.quantity, price: r.price });
    o.total += r.price * r.quantity;
  }
  res.render('admin/my', { user: req.session.user, products, orders, flashMsg: req.flash('error')[0] || null });
});

router.get('/my/products/new', requireContributor, async (req, res) => {
  res.render('admin/product-form', { product: null, error: req.flash('error'), user: req.session.user,
    suggestions: await getProductSuggestions(), categoryTree: await getCategoryTree(), formBase: '/admin/my/products', isContributor: true });
});

router.post('/my/products/new', requireContributor, upload.array('images', 10), csrfAfterMulter, async (req, res) => {
  try {
    const f = productFields(req.body);
    if (!f.name || !(f.price >= 0)) { req.flash('error', 'Name and price are required.'); return res.redirect('/admin/my/products/new'); }
    const uploaded = await saveImages(req.files);
    await db.run(
      `INSERT INTO products (name, description, price, stock, image, images, category, dimension, material, care_instructions, origin, craft_type, artist_name, seller_id, approved, approval_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending')`,
      [f.name, f.description, f.price, f.stock, uploaded[0] || 'placeholder.jpg', uploaded.length ? JSON.stringify(uploaded) : null,
       f.category, f.dimension, f.material, f.care_instructions, f.origin, f.craft_type, f.artist_name, req.session.user.id]);
    notify(OWNER_EMAIL, `New product awaiting approval: ${f.name}`,
      `<p><strong>${esc(req.session.user.name)}</strong> submitted <strong>${esc(f.name)}</strong> (₹${f.price}).</p><p><a href="${SITE_URL}/admin/approvals">Review in Approvals →</a></p>`);
    req.flash('error', '✓ Product submitted. It will appear on the website once Hathekhori approves it.');
    res.redirect('/admin/my');
  } catch (err) {
    console.error('Contributor add product error:', err);
    req.flash('error', 'Failed to save product. Please try again.');
    res.redirect('/admin/my/products/new');
  }
});

router.get('/my/products/edit/:id', requireContributor, async (req, res) => {
  const product = await ownProduct(req);
  if (!product) return res.redirect('/admin/my');
  res.render('admin/product-form', { product, error: req.flash('error'), user: req.session.user,
    suggestions: await getProductSuggestions(), categoryTree: await getCategoryTree(), formBase: '/admin/my/products', isContributor: true });
});

router.post('/my/products/edit/:id', requireContributor, upload.array('images', 10), csrfAfterMulter, async (req, res) => {
  try {
    const product = await ownProduct(req);
    if (!product) return res.redirect('/admin/my');
    const f = productFields(req.body);
    let image = product.image, images = product.images || null;
    if (req.files && req.files.length) { const up = await saveImages(req.files); image = up[0]; images = JSON.stringify(up); }
    // Any change goes back for approval and is hidden until approved
    await db.run(
      `UPDATE products SET name=?, description=?, price=?, stock=?, image=?, images=?, category=?, dimension=?, material=?, care_instructions=?, origin=?, craft_type=?, artist_name=?,
       approved=0, approval_status='pending', approval_note=NULL WHERE id=? AND seller_id=?`,
      [f.name, f.description, f.price, f.stock, image, images, f.category, f.dimension, f.material, f.care_instructions, f.origin, f.craft_type, f.artist_name, product.id, req.session.user.id]);
    notify(OWNER_EMAIL, `Product edited, awaiting approval: ${f.name}`,
      `<p><strong>${esc(req.session.user.name)}</strong> edited <strong>${esc(f.name)}</strong> (₹${f.price}).</p><p><a href="${SITE_URL}/admin/approvals">Review in Approvals →</a></p>`);
    req.flash('error', '✓ Changes submitted for approval. The product is hidden from the website until approved.');
    res.redirect('/admin/my');
  } catch (err) {
    console.error('Contributor edit product error:', err);
    req.flash('error', 'Failed to update product. Please try again.');
    res.redirect('/admin/my/products/edit/' + req.params.id);
  }
});

// Contributor Excel: download / upload their own products only (changes go back for approval)
router.get('/my/products/export', requireContributor, async (req, res) => {
  const products = await db.all('SELECT id, name, price, stock, category, description, material, origin, craft_type, care_instructions, artist_name FROM products WHERE seller_id = ? ORDER BY id', [req.session.user.id]);
  sendProductsSheet(res, products, 'my-hathekhori-products.xlsx');
});

router.post('/my/products/import', requireContributor, upload.single('bulkFile'), csrfAfterMulter, async (req, res) => {
  const uid = req.session.user.id;
  let updated = 0, added = 0, skipped = 0;
  try {
    const XLSX = require('xlsx');
    const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
    for (const row of XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]])) {
      const r = parseProductRow(row);
      if (!r.name) { skipped++; continue; }
      const own = r.id ? await db.get('SELECT id, artist_name FROM products WHERE id = ? AND seller_id = ?', [r.id, uid]) : null;
      if (r.id && !own) { skipped++; continue; } // not theirs
      if (own) {
        await db.run(`UPDATE products SET name=?, price=?, stock=?, category=?, description=?, material=?, origin=?, craft_type=?, care_instructions=?, artist_name=?,
          approved=0, approval_status='pending', approval_note=NULL WHERE id=? AND seller_id=?`,
          [r.name, r.price, r.stock, r.category, r.description, r.material, r.origin, r.craft_type, r.care_instructions,
           r.artist_name === undefined ? own.artist_name : r.artist_name, own.id, uid]);
        updated++;
      } else {
        await db.run(`INSERT INTO products (name, price, stock, category, description, material, origin, craft_type, care_instructions, image, artist_name, seller_id, approved, approval_status)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'placeholder.jpg', ?, ?, 0, 'pending')`,
          [r.name, r.price, r.stock, r.category, r.description, r.material, r.origin, r.craft_type, r.care_instructions, r.artist_name ?? null, uid]);
        added++;
      }
    }
    if (updated + added) notify(OWNER_EMAIL, `${esc(req.session.user.name)} uploaded ${updated + added} product(s) for approval`,
      `<p><strong>${esc(req.session.user.name)}</strong> uploaded a spreadsheet: ${added} new, ${updated} updated.</p><p><a href="${SITE_URL}/admin/approvals">Review in Approvals →</a></p>`);
    req.flash('error', `✓ Upload done: ${added} added, ${updated} updated${skipped ? `, ${skipped} skipped` : ''}. They'll appear on the website after approval.`);
  } catch (err) {
    console.error('Contributor import error:', err);
    req.flash('error', '✗ Upload failed: ' + err.message);
  }
  res.redirect('/admin/my');
});

router.post('/my/products/delete/:id', requireContributor, async (req, res) => {
  await db.run('DELETE FROM products WHERE id = ? AND seller_id = ?', [req.params.id, req.session.user.id]);
  req.flash('error', '✓ Product deleted.');
  res.redirect('/admin/my');
});

// --- Shop admin: manage contributors ---
router.get('/contributors', requireAdmin, async (req, res) => {
  const contributors = await db.all(`
    SELECT u.id, u.name, u.email, u.created_at,
      (SELECT COUNT(*) FROM products p WHERE p.seller_id = u.id) AS total,
      (SELECT COUNT(*) FROM products p WHERE p.seller_id = u.id AND COALESCE(p.approved, 1) = 1) AS live,
      (SELECT COUNT(*) FROM products p WHERE p.seller_id = u.id AND p.approval_status = 'pending') AS pending
    FROM users u WHERE u.role = 'contributor' ORDER BY u.id`);
  res.render('admin/contributors', { user: req.session.user, contributors, flashMsg: req.flash('error')[0] || null });
});

router.post('/contributors/new', requireAdmin, async (req, res) => {
  const name = String(req.body.name || '').trim(), email = String(req.body.email || '').trim().toLowerCase(), password = String(req.body.password || '');
  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { req.flash('error', '✗ Enter a name and a valid email.'); return res.redirect('/admin/contributors'); }
  const existing = await db.get('SELECT id, is_admin FROM users WHERE LOWER(email) = ?', [email]);
  if (existing) {
    if (existing.is_admin) { req.flash('error', '✗ That email belongs to an admin.'); return res.redirect('/admin/contributors'); }
    await db.run("UPDATE users SET role = 'contributor' WHERE id = ?", [existing.id]);
    req.flash('error', `✓ ${email} already had an account and is now a contributor (their password is unchanged).`);
    return res.redirect('/admin/contributors');
  }
  if (password.length < 6) { req.flash('error', '✗ Password must be at least 6 characters.'); return res.redirect('/admin/contributors'); }
  const bcrypt = require('bcrypt');
  await db.run("INSERT INTO users (name, email, password, role) VALUES (?, ?, ?, 'contributor')", [name, email, await bcrypt.hash(password, 10)]);
  notify(email, 'You are now a Hathekhori contributor',
    `<p>Hi ${esc(name)},</p><p>You can now list your handmade products on Hathekhori. Log in at <a href="${SITE_URL}/login">${SITE_URL}/login</a> with this email and the password you were given, then open <strong>My Products</strong>.</p><p>Every product is reviewed by Hathekhori before it appears on the website. You can change your password under My Products → Change Password.</p>`);
  req.flash('error', `✓ Contributor ${name} (${email}) created.`);
  res.redirect('/admin/contributors');
});

router.post('/contributors/:id/remove', requireAdmin, async (req, res) => {
  await db.run("UPDATE users SET role = NULL WHERE id = ? AND role = 'contributor'", [req.params.id]);
  await db.run('UPDATE products SET approved = 0 WHERE seller_id = ?', [req.params.id]);
  req.flash('error', '✓ Contributor access removed and their products hidden from the website.');
  res.redirect('/admin/contributors');
});

// --- Shop admin: product approvals ---
router.get('/approvals', requireAdmin, async (req, res) => {
  const pending = await db.all(`
    SELECT p.*, u.name AS seller_name, u.email AS seller_email FROM products p
    LEFT JOIN users u ON u.id = p.seller_id
    WHERE p.approval_status = 'pending' ORDER BY p.id`);
  res.render('admin/approvals', { user: req.session.user, pending, flashMsg: req.flash('error')[0] || null });
});

router.post('/approvals/:id/:decision', requireAdmin, async (req, res) => {
  const p = await db.get('SELECT p.*, u.email AS seller_email, u.name AS seller_name FROM products p LEFT JOIN users u ON u.id = p.seller_id WHERE p.id = ?', [req.params.id]);
  if (!p) return res.redirect('/admin/approvals');
  if (req.params.decision === 'approve') {
    await db.run("UPDATE products SET approved = 1, approval_status = 'approved', approval_note = NULL WHERE id = ?", [p.id]);
    notify(p.seller_email, `Approved: ${p.name} is now live`,
      `<p>Hi ${esc(p.seller_name)},</p><p>Your product <strong>${esc(p.name)}</strong> has been approved and is now on the website: <a href="${SITE_URL}/product/${p.id}">${SITE_URL}/product/${p.id}</a></p>`);
    req.flash('error', `✓ "${p.name}" approved and live.`);
  } else {
    const note = String(req.body.note || '').trim().slice(0, 500) || null;
    await db.run("UPDATE products SET approved = 0, approval_status = 'rejected', approval_note = ? WHERE id = ?", [note, p.id]);
    notify(p.seller_email, `Changes needed: ${p.name}`,
      `<p>Hi ${esc(p.seller_name)},</p><p>Your product <strong>${esc(p.name)}</strong> was not approved yet.${note ? ` Note from Hathekhori: <em>${esc(note)}</em>` : ''}</p><p>You can edit it in <a href="${SITE_URL}/admin/my">My Products</a> and it will be reviewed again.</p>`);
    req.flash('error', `✓ "${p.name}" sent back to the contributor.`);
  }
  res.redirect('/admin/approvals');
});

module.exports = router;
