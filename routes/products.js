const express = require('express');
const { gaItem, ecommerce } = require('./analytics');
const { getRatingMap, getProductReviews } = require('./reviews');
const seo = require('./seo');
const router = express.Router();
const { db } = require('../database');
const { getDiscountMap, applyDiscount } = require('./cartPricing');

router.get('/', async (req, res) => {
  const { search, category, page, sort } = req.query;

  const ua = req.headers['user-agent'] || '';
  const isMobile = /Mobile|Android|iPhone|iPad|iPod/i.test(ua);
  const perPage = isMobile ? 10 : 20;

  const currentPage = Math.max(1, parseInt(page) || 1);
  const offset = (currentPage - 1) * perPage;

  const orderMap = {
    'price-asc':  'price ASC',
    'price-desc': 'price DESC',
    'name-asc':   'name ASC',
    'name-desc':  'name DESC',
  };
  const orderBy = orderMap[sort] || 'created_at DESC';

  let countSql, dataSql, params;

  let products, totalProducts;

  if (search) {
    countSql = 'SELECT COUNT(*) as total FROM (SELECT * FROM products WHERE COALESCE(approved, 1) = 1) products WHERE name LIKE ? OR description LIKE ?';
    dataSql  = `SELECT * FROM (SELECT * FROM products WHERE COALESCE(approved, 1) = 1) products WHERE name LIKE ? OR description LIKE ? ORDER BY ${orderBy} LIMIT ? OFFSET ?`;
    params   = [`%${search}%`, `%${search}%`];
    const countRow = await db.get(countSql, params);
    totalProducts = countRow ? countRow.total : 0;
    products = await db.all(dataSql, [...params, perPage, offset]);
  } else if (category === 'hand-made-jewelry') {
    const jewelryCats = ['earrings', 'pendants', 'terracotta'];
    const placeholders = jewelryCats.map(() => '?').join(',');
    countSql = `SELECT COUNT(*) as total FROM (SELECT * FROM products WHERE COALESCE(approved, 1) = 1) products WHERE category IN (${placeholders})`;
    dataSql  = `SELECT * FROM (SELECT * FROM products WHERE COALESCE(approved, 1) = 1) products WHERE category IN (${placeholders}) ORDER BY ${orderBy} LIMIT ? OFFSET ?`;
    params   = jewelryCats;
    const countRow = await db.get(countSql, params);
    totalProducts = countRow ? countRow.total : 0;
    products = await db.all(dataSql, [...params, perPage, offset]);
  } else if (category === 'hand-painted-tote-bags') {
    countSql = 'SELECT COUNT(*) as total FROM (SELECT * FROM products WHERE COALESCE(approved, 1) = 1) products WHERE category = ?';
    dataSql  = `SELECT * FROM (SELECT * FROM products WHERE COALESCE(approved, 1) = 1) products WHERE category = ? ORDER BY ${orderBy} LIMIT ? OFFSET ?`;
    params   = ['hand-painted'];
    const countRow = await db.get(countSql, params);
    totalProducts = countRow ? countRow.total : 0;
    products = await db.all(dataSql, [...params, perPage, offset]);
  } else if (category === 'mini-canvas-art-work') {
    const canvasCats = ['mini-canvas', 'scenic'];
    const placeholders = canvasCats.map(() => '?').join(',');
    countSql = `SELECT COUNT(*) as total FROM (SELECT * FROM products WHERE COALESCE(approved, 1) = 1) products WHERE category IN (${placeholders})`;
    dataSql  = `SELECT * FROM (SELECT * FROM products WHERE COALESCE(approved, 1) = 1) products WHERE category IN (${placeholders}) ORDER BY ${orderBy} LIMIT ? OFFSET ?`;
    params   = canvasCats;
    const countRow = await db.get(countSql, params);
    totalProducts = countRow ? countRow.total : 0;
    products = await db.all(dataSql, [...params, perPage, offset]);
  } else if (category) {
    countSql = 'SELECT COUNT(*) as total FROM (SELECT * FROM products WHERE COALESCE(approved, 1) = 1) products WHERE category = ?';
    dataSql  = `SELECT * FROM (SELECT * FROM products WHERE COALESCE(approved, 1) = 1) products WHERE category = ? ORDER BY ${orderBy} LIMIT ? OFFSET ?`;
    params   = [category];
    const countRow = await db.get(countSql, params);
    totalProducts = countRow ? countRow.total : 0;
    products = await db.all(dataSql, [...params, perPage, offset]);
  } else if (!sort) {
    // Round-robin across all categories, reshuffled on every request
    const allProducts = await db.all('SELECT * FROM (SELECT * FROM products WHERE COALESCE(approved, 1) = 1) products ORDER BY RANDOM()');
    totalProducts = allProducts.length;
    // Group by category preserving random order
    const byCategory = {};
    for (const p of allProducts) {
      if (!byCategory[p.category]) byCategory[p.category] = [];
      byCategory[p.category].push(p);
    }
    // Interleave: one from each category per round
    const interleaved = [];
    const pools = Object.values(byCategory);
    const maxLen = Math.max(...pools.map(a => a.length));
    for (let i = 0; i < maxLen; i++) {
      for (const pool of pools) {
        if (pool[i]) interleaved.push(pool[i]);
      }
    }
    products = interleaved.slice(offset, offset + perPage);
  } else {
    countSql = 'SELECT COUNT(*) as total FROM (SELECT * FROM products WHERE COALESCE(approved, 1) = 1) products';
    dataSql  = `SELECT * FROM (SELECT * FROM products WHERE COALESCE(approved, 1) = 1) products ORDER BY ${orderBy} LIMIT ? OFFSET ?`;
    params   = [];
    const countRow = await db.get(countSql, params);
    totalProducts = countRow ? countRow.total : 0;
    products = await db.all(dataSql, [...params, perPage, offset]);
  }

  const totalPages = Math.ceil(totalProducts / perPage);

  const catRows = await db.all('SELECT DISTINCT category FROM (SELECT * FROM products WHERE COALESCE(approved, 1) = 1) products');
  const rawCats = catRows.map(r => r.category);

  const jewelrySet  = new Set(['earrings', 'pendants', 'terracotta']);
  const toteSet     = new Set(['hand-painted']);
  const canvasSet   = new Set(['mini-canvas', 'scenic']);

  const suppressedSet = new Set([...jewelrySet, ...toteSet, ...canvasSet]);
  const baseCategories = rawCats.filter(c => !suppressedSet.has(c));

  if (rawCats.some(c => jewelrySet.has(c)))  baseCategories.push('hand-made-jewelry');
  if (rawCats.some(c => toteSet.has(c)))     baseCategories.push('hand-painted-tote-bags');
  if (rawCats.some(c => canvasSet.has(c)))   baseCategories.push('mini-canvas-art-work');

  const categories = baseCategories;

  const slides = await db.all('SELECT * FROM banners WHERE active = 1 ORDER BY sort_order ASC, id ASC');
  // Preload the first hero slide (the image visitors actually see first)
  const lcpImageUrl = slides.length ? seo.cdnImg(slides[0].image, 1600) : null;
  const lcpSrcset = slides.length ? seo.cdnSrcset(slides[0].image, [640, 960, 1280, 1600]) : '';
  const discountMap = await getDiscountMap();
  res.render('index', {
    lcpImageUrl, lcpSrcset, lcpSizes: '100vw',
    jsonLd: seo.siteJsonLd,
    ogImage: slides.length ? seo.ogImg(slides[0].image) : undefined,
    ...(search || category || (page && page !== '1') ? { noindex: true } : {}),
    products,
    categories,
    search,
    category,
    sort: sort || null,
    user: req.session.user || null,
    currentPage,
    totalPages,
    perPage,
    slides,
    discountMap,
    applyDiscount
  });
});

router.get('/product/:id', async (req, res) => {
  const product = await db.get('SELECT * FROM (SELECT * FROM products WHERE COALESCE(approved, 1) = 1) products WHERE id = ?', [req.params.id]);
  if (!product) return res.redirect('/');

  // Related products: same category, excluding current
  const relatedProducts = await db.all(
    'SELECT * FROM (SELECT * FROM products WHERE COALESCE(approved, 1) = 1) products WHERE category = ? AND id != ? ORDER BY created_at DESC LIMIT 4',
    [product.category, product.id]
  );

  // Wishlist state for current user
  let isWishlisted = false;
  if (req.session.user) {
    const row = await db.get(
      'SELECT id FROM wishlists WHERE user_id = ? AND product_id = ?',
      [req.session.user.id, product.id]
    );
    isWishlisted = !!row;
  }

  const discountMap = await getDiscountMap();
  const salePrice = applyDiscount(product.price, product.category, discountMap);
  const reviews = await getProductReviews(product.id);
  const rating = reviews.length ? { avg: reviews.reduce((s, r) => s + r.rating, 0) / reviews.length, count: reviews.length } : null;
  let pdImgs = [];
  try { pdImgs = product.images ? JSON.parse(product.images) : []; } catch (_) {}
  if (!pdImgs.length && product.image && product.image !== 'placeholder.jpg') pdImgs = [product.image];
  const catName = (product.category || '').replace(/-/g, ' ');
  res.render('product', {
    pageTitle: product.name,
    pageDescription: seo.shorten(product.description) || `${product.name} – handmade ${catName} from Hathekhori. ₹${salePrice}, crafted by artisans in India.`,
    ogImage: seo.ogImg(pdImgs[0]),
    ogType: 'product',
    lcpImageUrl: pdImgs[0] ? seo.cdnImg(pdImgs[0], 1000) : null,
    lcpSrcset: pdImgs[0] ? seo.cdnSrcset(pdImgs[0]) : '',
    lcpSizes: '(max-width: 768px) 100vw, 560px',
    jsonLd: seo.productJsonLd(product, { salePrice, images: pdImgs, rating, reviews }),
    reviews, rating,
    gaPageEvents: [{ name: 'view_item', params: ecommerce([gaItem(product, 1, salePrice)]) }],
    product,
    user: req.session.user || null,
    relatedProducts,
    isWishlisted,
    discountMap,
    applyDiscount
  });
});

router.get('/about', (req, res) => {
  res.render('about', {
    user: req.session.user,
    pageTitle: 'About Us – Our Artisans and Story',
    pageDescription: 'Meet Hathekhori: handmade crafts rooted in Bengali tradition. Learn about our artisans, the folk art forms we work with, and how every piece is made by hand.',
  });
});

// ===== Collection pages =====
// Built from the categories table (Admin → Manage categories). A top-level
// category is a collection; its sub-categories are the ?sub= filters.
// The original four collections keep their hand-written pages and blurbs.
const fs = require('fs');
const path = require('path');
const { getNavCategories } = require('./navCategories');

const COLLECTION_FALLBACK = {   // used only if the categories table is empty
  'wearable-art': ['earrings', 'pendants', 'terracotta'],
  'artisan-totes': ['embroidered', 'hand-painted'],
  'canvas-tales': ['mini-canvas', 'scenic', 'mdf'],
  'handmade-treasures': ['diaries', 'keychains', 'frames', 'bookmarks'],
};

router.get('/collection/:slug', async (req, res, next) => {
  const slug = req.params.slug;
  const nav = await getNavCategories().catch(() => []);
  let group = nav.find(g => g.slug === slug);

  if (!group) {
    // A sub-category slug was used directly: send it to its parent collection
    const parent = nav.find(g => g.children.some(c => c.slug === slug));
    if (parent) return res.redirect(301, `/collection/${parent.slug}?sub=${encodeURIComponent(slug)}`);
    if (!COLLECTION_FALLBACK[slug]) return next();
    group = { name: slug, slug, children: COLLECTION_FALLBACK[slug].map(s => ({ name: s, slug: s })) };
  }

  const slugs = group.children.length ? group.children.map(c => c.slug) : [group.slug];
  const sub = typeof req.query.sub === 'string' && req.query.sub ? req.query.sub : null;
  let products;
  if (sub) {
    products = await db.all('SELECT * FROM (SELECT * FROM products WHERE COALESCE(approved, 1) = 1) products WHERE category = ? ORDER BY created_at DESC', [sub]);
  } else {
    const ph = slugs.map(() => '?').join(',');
    products = await db.all(`SELECT * FROM (SELECT * FROM products WHERE COALESCE(approved, 1) = 1) products WHERE category IN (${ph}) ORDER BY created_at DESC`, slugs);
  }
  const discountMap = await getDiscountMap();
  const subName = sub ? ((group.children.find(c => c.slug === sub) || {}).name || sub.replace(/-/g, ' ')) : null;

  const custom = `collection-${slug}`;
  const view = fs.existsSync(path.join(__dirname, '..', 'views', custom + '.ejs')) ? custom : 'collection';
  const ratingMap = await getRatingMap(products.map(p => p.id));
  const firstImg = products.map(p => p.image).find(i => i && i !== 'placeholder.jpg');
  res.render(view, {
    user: req.session.user || null, products, sub, subName, collection: group, discountMap, applyDiscount, ratingMap,
    pageTitle: subName ? `${subName} – ${group.name}` : `${group.name} – Handmade Collection`,
    pageDescription: subName
      ? `Shop handmade ${subName.toLowerCase()} from Hathekhori's ${group.name} collection. ${products.length} pieces crafted by Indian artisans.`
      : `Shop Hathekhori's ${group.name} collection${group.children.length ? ': ' + group.children.map(c => c.name).join(', ') : ''}. Handmade by artisans across India.`,
    ogImage: seo.ogImg(firstImg),
  });
});

module.exports = router;
