const express = require('express');
const router = express.Router();
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const { rateLimit } = require('express-rate-limit');
const { db } = require('../database');

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: 'Too many attempts. Please try again in 15 minutes.',
  standardHeaders: true,
  legacyHeaders: false,
});

// ── Google OAuth Strategy ──────────────────────────────────────────────────
if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
  passport.use(new GoogleStrategy({
    clientID:     process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    callbackURL:  process.env.GOOGLE_CALLBACK_URL || '/auth/google/callback'
  }, async (accessToken, refreshToken, profile, done) => {
    try {
      const email = profile.emails[0].value;
      const name  = profile.displayName;
      let user = await db.get('SELECT * FROM users WHERE google_id = ?', [profile.id]);
      if (!user) {
        user = await db.get('SELECT * FROM users WHERE email = ?', [email]);
        if (user) {
          await db.run('UPDATE users SET google_id = ? WHERE id = ?', [profile.id, user.id]);
        } else {
          await db.run(
            'INSERT INTO users (name, email, google_id) VALUES (?, ?, ?)',
            [name, email, profile.id]
          );
          user = await db.get('SELECT * FROM users WHERE google_id = ?', [profile.id]);
        }
      }
      return done(null, user);
    } catch (err) {
      return done(err);
    }
  }));

  passport.serializeUser((user, done) => done(null, user.id));
  passport.deserializeUser(async (id, done) => {
    const user = await db.get('SELECT * FROM users WHERE id = ?', [id]);
    done(null, user);
  });
}

// ── Email / Password routes ────────────────────────────────────────────────
router.get('/login', (req, res) => {
  res.render('login', {
    error: req.flash('error'),
    success: req.flash('success'),
    user: req.session.user || null,
    googleEnabled: !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET)
  });
});

router.post('/login', authLimiter, async (req, res) => {
  const { email, password } = req.body;
  const user = await db.get('SELECT * FROM users WHERE email = ?', [email]);
  if (!user || !user.password || !(await bcrypt.compare(password, user.password))) {
    req.flash('error', 'Invalid email or password.');
    return res.redirect('/login');
  }
  req.session.user = { id: user.id, name: user.name, email: user.email, is_admin: user.is_admin, role: user.role || null };
  res.redirect(user.is_admin ? '/admin' : user.role === 'contributor' ? '/admin/my' : '/');
});

router.get('/register', (req, res) => {
  res.render('register', {
    error: req.flash('error'),
    user: req.session.user || null,
    googleEnabled: !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET)
  });
});

router.post('/register', authLimiter, async (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !email || !password) {
    req.flash('error', 'All fields are required.');
    return res.redirect('/register');
  }
  const existing = await db.get('SELECT id FROM users WHERE email = ?', [email]);
  if (existing) {
    req.flash('error', 'Email already registered.');
    return res.redirect('/register');
  }
  const hash = await bcrypt.hash(password, 10);
  await db.run('INSERT INTO users (name, email, password) VALUES (?, ?, ?)', [name, email, hash]);
  req.flash('success', 'Account created! Please log in.');
  res.redirect('/login');
});

// Quick sign-up from the welcome banner (views/partials/signup-banner.ejs).
// Same rules as /register, but answers JSON and signs the visitor in straight away.
router.post('/register/quick', authLimiter, async (req, res) => {
  try {
    const name = String(req.body.name || '').trim().slice(0, 100);
    const email = String(req.body.email || '').trim().toLowerCase().slice(0, 200);
    const password = String(req.body.password || '');
    if (!name || !email || !password) return res.status(400).json({ error: 'Please fill in all fields.' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Please enter a valid email address.' });
    if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });

    const existing = await db.get('SELECT id FROM users WHERE LOWER(email) = ?', [email]);
    if (existing) return res.status(409).json({ error: 'You already have an account with this email.', login: true });

    const hash = await bcrypt.hash(password, 10);
    await db.run('INSERT INTO users (name, email, password) VALUES (?, ?, ?)', [name, email, hash]);
    const user = await db.get('SELECT id, name, email, is_admin FROM users WHERE email = ?', [email]);
    req.session.user = { id: user.id, name: user.name, email: user.email, is_admin: user.is_admin };

    // Let the shop owner know, so the welcome offer can be honoured on the first order
    const { sendMail, isConfigured, escapeHtml } = require('./mailer');
    if (isConfigured()) {
      sendMail({
        label: 'Hathekhori',
        to: 'contact.hathekhori@gmail.com',
        subject: `New sign-up via welcome banner: ${name}`,
        text: `${name} (${email}) created an account from the welcome banner and received coupon HATHEKHORI10 (10% off the first order, up to ₹50).`,
        html: `<p><strong>${escapeHtml(name)}</strong> (${escapeHtml(email)}) created an account from the welcome banner and received coupon <strong>HATHEKHORI10</strong> (10% off the first order, up to ₹50).</p>`,
      }).catch(err => console.error('[Signup] Owner notification failed:', err.message));
    }

    req.session.save(() => res.json({ ok: true, name: user.name }));
  } catch (err) {
    console.error('Quick register error:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// ── Change password (signed-in users) ──────────────────────────────────────
function requireSignedIn(req, res, next) {
  if (!req.session.user) return res.redirect('/login');
  next();
}

router.get('/account/password', requireSignedIn, (req, res) => {
  res.render('change-password', {
    error: req.flash('error'),
    success: req.flash('success'),
    user: req.session.user,
  });
});

router.post('/account/password', requireSignedIn, authLimiter, async (req, res) => {
  const { current_password, password, confirm_password } = req.body;
  const user = await db.get('SELECT * FROM users WHERE id = ?', [req.session.user.id]);
  if (!user) return res.redirect('/login');
  if (user.password && !(await bcrypt.compare(current_password || '', user.password))) {
    req.flash('error', 'Your current password is incorrect.');
    return res.redirect('/account/password');
  }
  if (!password || password.length < 6) {
    req.flash('error', 'New password must be at least 6 characters.');
    return res.redirect('/account/password');
  }
  if (password !== confirm_password) {
    req.flash('error', 'New passwords do not match.');
    return res.redirect('/account/password');
  }
  await db.run('UPDATE users SET password = ? WHERE id = ?', [await bcrypt.hash(password, 10), user.id]);
  req.flash('success', 'Password changed.');
  res.redirect('/account/password');
});

router.get('/logout', (req, res) => {
  req.session.destroy();
  res.redirect('/');
});

// ── Forgot Password ────────────────────────────────────────────────────────
router.get('/forgot-password', (req, res) => {
  res.render('forgot-password', {
    error: req.flash('error'),
    success: req.flash('success'),
    user: req.session.user || null
  });
});

router.post('/forgot-password', authLimiter, async (req, res) => {
  const { email } = req.body;
  const user = await db.get('SELECT * FROM users WHERE email = ?', [email]);
  // Always show success to prevent email enumeration
  if (!user || !user.password) {
    req.flash('success', 'If that email exists, a reset link has been sent.');
    return res.redirect('/forgot-password');
  }

  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

  await db.run('DELETE FROM password_resets WHERE user_id = ?', [user.id]);
  await db.run(
    'INSERT INTO password_resets (user_id, token, expires_at) VALUES (?, ?, ?)',
    [user.id, token, expires.toISOString()]
  );

  const baseUrl = process.env.BASE_URL || `${req.protocol}://${req.get('host')}`;
  const resetUrl = `${baseUrl}/reset-password/${token}`;

  const { sendMail, isConfigured, escapeHtml } = require('./mailer');
  if (!isConfigured()) {
    console.error('[ForgotPassword] RESEND_API_KEY is not set');
    req.flash('error', 'Email service is not configured. Please contact support.');
    return res.redirect('/forgot-password');
  }

  try {
    await sendMail({
      label: 'Hathekhori',
      to: user.email,
      subject: 'Reset your Hathekhori password',
      text: `Hi ${user.name},\n\nClick the link below to reset your password. It expires in 1 hour.\n\n${resetUrl}\n\nIf you didn't request this, you can ignore this email.\n\n– Hathekhori`,
      html: `<p>Hi ${escapeHtml(user.name)},</p><p>Click the button below to reset your password. The link expires in <strong>1 hour</strong>.</p><p><a href="${resetUrl}" style="display:inline-block;padding:12px 28px;background:#898AC4;color:#fff;border-radius:6px;text-decoration:none;font-family:Inter,sans-serif;font-weight:600;">Reset Password</a></p><p style="font-size:0.82rem;color:#888;">Or copy this link: ${resetUrl}</p><p style="font-size:0.82rem;color:#aaa;">If you didn't request this, ignore this email.</p>`
    });
  } catch (err) {
    console.error('[ForgotPassword] Email error:', err.message);
    req.flash('error', 'Failed to send reset email. Please try again later.');
    return res.redirect('/forgot-password');
  }

  req.flash('success', 'If that email exists, a reset link has been sent.');
  res.redirect('/forgot-password');
});

// ── Reset Password ─────────────────────────────────────────────────────────
router.get('/reset-password/:token', async (req, res) => {
  const row = await db.get(
    'SELECT * FROM password_resets WHERE token = ? AND used = 0',
    [req.params.token]
  );
  if (!row || new Date(row.expires_at) < new Date()) {
    req.flash('error', 'This reset link is invalid or has expired.');
    return res.redirect('/forgot-password');
  }
  res.render('reset-password', {
    token: req.params.token,
    error: req.flash('error'),
    user: req.session.user || null
  });
});

router.post('/reset-password/:token', authLimiter, async (req, res) => {
  const { password, confirm_password } = req.body;
  const row = await db.get(
    'SELECT * FROM password_resets WHERE token = ? AND used = 0',
    [req.params.token]
  );
  if (!row || new Date(row.expires_at) < new Date()) {
    req.flash('error', 'This reset link is invalid or has expired.');
    return res.redirect('/forgot-password');
  }
  if (!password || password.length < 6) {
    req.flash('error', 'Password must be at least 6 characters.');
    return res.redirect(`/reset-password/${req.params.token}`);
  }
  if (password !== confirm_password) {
    req.flash('error', 'Passwords do not match.');
    return res.redirect(`/reset-password/${req.params.token}`);
  }
  const hash = await bcrypt.hash(password, 10);
  await db.run('UPDATE users SET password = ? WHERE id = ?', [hash, row.user_id]);
  await db.run('UPDATE password_resets SET used = 1 WHERE id = ?', [row.id]);
  req.flash('success', 'Password updated! Please log in.');
  res.redirect('/login');
});

// ── Google OAuth routes ────────────────────────────────────────────────────
router.get('/auth/google',
  passport.authenticate('google', { scope: ['profile', 'email'] })
);

router.get('/auth/google/callback',
  passport.authenticate('google', { failureRedirect: '/login', session: false }),
  (req, res) => {
    req.session.user = {
      id: req.user.id,
      name: req.user.name,
      email: req.user.email,
      is_admin: req.user.is_admin,
      role: req.user.role || null
    };
    res.redirect(req.user.is_admin ? '/admin' : req.user.role === 'contributor' ? '/admin/my' : '/');
  }
);

module.exports = router;
