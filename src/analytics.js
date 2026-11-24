// Payment analytics for admin (whole store) and authors (their own titles)
const { db } = require('./db');

const RANGES = {
  '7d': { label: 'Last 7 days', days: 7 },
  '30d': { label: 'Last 30 days', days: 30 },
  '90d': { label: 'Last 90 days', days: 90 },
  '12m': { label: 'Last 12 months', days: 365 },
  'ytd': { label: 'This year' },
  'all': { label: 'All time' },
};

const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

/** Work out the date window from ?range= or ?from=&to= (YYYY-MM-DD, inclusive). */
function parseRange(q = {}) {
  const today = new Date();
  let key = RANGES[q.range] ? q.range : '30d';
  let from, to = ymd(new Date(today.getTime() + 864e5)); // exclusive upper bound = tomorrow
  const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
  if (isDate(q.from) || isDate(q.to)) {
    key = 'custom';
    from = isDate(q.from) ? q.from : '2000-01-01';
    to = isDate(q.to) ? ymd(new Date(Date.parse(q.to + 'T00:00:00Z') + 864e5)) : to;
  } else if (key === 'all') {
    const first = db.prepare("SELECT MIN(paid_at) m FROM orders WHERE status = 'paid'").get().m;
    from = first ? first.slice(0, 10) : ymd(today);
  } else if (key === 'ytd') {
    from = `${today.getUTCFullYear()}-01-01`;
  } else {
    from = ymd(new Date(today.getTime() - (RANGES[key].days - 1) * 864e5));
  }
  const spanDays = Math.max(1, Math.round((Date.parse(to) - Date.parse(from)) / 864e5));
  const bucket = spanDays <= 92 ? 'day' : 'month';
  const label = key === 'custom' ? `${from} to ${ymd(new Date(Date.parse(to) - 864e5))}` : RANGES[key].label;
  return { key, from, to, toInclusive: ymd(new Date(Date.parse(to) - 864e5)), label, bucket, spanDays };
}

/** Shared WHERE clause: paid, real (not admin test copies), inside the window, optionally scoped. */
function scope({ range, authorId = null, productId = null }) {
  const where = [`o.status = 'paid'`, `o.admin_note IS NOT 'Admin test copy'`, `o.paid_at >= ?`, `o.paid_at < ?`];
  const params = [range.from, range.to];
  if (authorId) { where.push('oi.author_id = ?'); params.push(authorId); }
  if (productId) { where.push('oi.product_id = ?'); params.push(productId); }
  return { sql: where.join(' AND '), params };
}

const BASE = `FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN products p ON p.id = oi.product_id JOIN users u ON u.id = o.user_id`;
// How the buyer paid
const CHANNEL = `CASE WHEN o.total_kobo = 0 THEN 'free' WHEN o.method = 'manual' THEN 'manual' ELSE o.method END`;
// What the store keeps from each item (whole price for store titles, commission for author titles)
const STORE_SHARE = `CASE WHEN oi.author_id IS NULL THEN oi.price_kobo ELSE oi.price_kobo - oi.author_earning_kobo END`;

function summary(opts) {
  const s = scope(opts);
  const k = db.prepare(`SELECT COUNT(*) units, COUNT(DISTINCT o.id) orders, COUNT(DISTINCT o.user_id) buyers,
      COALESCE(SUM(oi.price_kobo),0) gross, COALESCE(SUM(oi.author_earning_kobo),0) royalties, COALESCE(SUM(${STORE_SHARE}),0) store_share,
      COUNT(DISTINCT oi.product_id) titles
    ${BASE} WHERE ${s.sql}`).get(...s.params);
  k.avg_price = k.units ? Math.round(k.gross / k.units / 100) * 100 : 0;
  // Delivery fees on paid orders in the window (scoped to the author's parcels when relevant)
  const dWhere = [`o.status = 'paid'`, `o.paid_at >= ?`, `o.paid_at < ?`, `sh.status != 'cancelled'`];
  const dParams = [opts.range.from, opts.range.to];
  if (opts.authorId) { dWhere.push('sh.author_id = ?'); dParams.push(opts.authorId); }
  if (opts.productId) { dWhere.push('sh.id IN (SELECT shipment_id FROM order_items WHERE product_id = ?)'); dParams.push(opts.productId); }
  k.delivery = db.prepare(`SELECT COALESCE(SUM(sh.fee_kobo),0) v FROM shipments sh JOIN orders o ON o.id = sh.order_id WHERE ${dWhere.join(' AND ')}`).get(...dParams).v;
  // How quickly bank transfers were confirmed (hours, median-ish via average)
  const conf = db.prepare(`SELECT AVG((julianday(o.paid_at) - julianday(o.created_at)) * 24) h FROM (SELECT DISTINCT o.id, o.paid_at, o.created_at
    ${BASE} WHERE ${s.sql} AND o.method = 'bank' AND o.total_kobo > 0) o`).get(...s.params).h;
  k.bank_confirm_hours = conf == null ? null : Math.round(conf * 10) / 10;
  // Previous period, for "vs previous" comparison
  const len = Date.parse(opts.range.to) - Date.parse(opts.range.from);
  const prev = { ...opts.range, from: ymd(new Date(Date.parse(opts.range.from) - len)), to: opts.range.from };
  const ps = scope({ ...opts, range: prev });
  const p = db.prepare(`SELECT COUNT(*) units, COALESCE(SUM(oi.price_kobo),0) gross ${BASE} WHERE ${ps.sql}`).get(...ps.params);
  k.prev_gross = p.gross; k.prev_units = p.units;
  k.change = p.gross ? Math.round((k.gross - p.gross) / p.gross * 100) : null;
  return k;
}

function series(opts) {
  const s = scope(opts);
  const fmt = opts.range.bucket === 'day' ? '%Y-%m-%d' : '%Y-%m';
  const rows = db.prepare(`SELECT strftime('${fmt}', o.paid_at) b, COUNT(*) units, SUM(oi.price_kobo) gross, SUM(oi.author_earning_kobo) royalties
    ${BASE} WHERE ${s.sql} GROUP BY b`).all(...s.params);
  const map = new Map(rows.map(r => [r.b, r]));
  const out = [];
  const start = new Date(opts.range.from + 'T00:00:00Z');
  const end = new Date(opts.range.to + 'T00:00:00Z');
  if (opts.range.bucket === 'day') {
    for (let d = start; d < end; d = new Date(d.getTime() + 864e5)) {
      const b = ymd(d), r = map.get(b) || {};
      out.push({ b, label: d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }), units: r.units || 0, gross: r.gross || 0, royalties: r.royalties || 0 });
    }
  } else {
    for (let d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1)); d < end; d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))) {
      const b = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`, r = map.get(b) || {};
      out.push({ b, label: d.toLocaleDateString('en-GB', { month: 'short', year: '2-digit', timeZone: 'UTC' }), units: r.units || 0, gross: r.gross || 0, royalties: r.royalties || 0 });
    }
  }
  return out;
}

function byBook(opts) {
  const s = scope(opts);
  return db.prepare(`SELECT p.id, p.title, p.slug, p.cover_file, p.kind, p.format, p.file_type, p.price_kobo AS list_price, p.rating_avg, p.rating_count,
      COUNT(*) units, COUNT(DISTINCT o.user_id) buyers, SUM(oi.price_kobo) gross, SUM(oi.author_earning_kobo) royalties, SUM(${STORE_SHARE}) store_share,
      SUM(CASE WHEN o.method = 'opay' AND o.total_kobo > 0 THEN oi.price_kobo ELSE 0 END) via_opay,
      SUM(CASE WHEN o.method = 'bank' AND o.total_kobo > 0 THEN oi.price_kobo ELSE 0 END) via_bank,
      MAX(o.paid_at) last_sale, a.pen_name
    ${BASE} LEFT JOIN authors a ON a.id = oi.author_id WHERE ${s.sql} GROUP BY p.id ORDER BY gross DESC, units DESC`).all(...s.params);
}

function methods(opts) {
  const s = scope(opts);
  return db.prepare(`SELECT ${CHANNEL} channel, COUNT(*) units, COUNT(DISTINCT o.id) orders, SUM(oi.price_kobo) gross
    ${BASE} WHERE ${s.sql} GROUP BY channel ORDER BY gross DESC`).all(...s.params);
}

function states(opts) {
  const s = scope(opts);
  return db.prepare(`SELECT o.ship_state state, COUNT(*) units, SUM(oi.price_kobo) gross ${BASE}
    WHERE ${s.sql} AND p.format = 'print' AND o.ship_state IS NOT NULL GROUP BY o.ship_state ORDER BY units DESC LIMIT 12`).all(...s.params);
}

function weekdays(opts) {
  const s = scope(opts);
  const rows = db.prepare(`SELECT CAST(strftime('%w', o.paid_at, '+1 hour') AS INTEGER) d, COUNT(*) units ${BASE} WHERE ${s.sql} GROUP BY d`).all(...s.params);
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((label, i) => ({ label, units: (rows.find(r => r.d === i) || {}).units || 0 }));
}

/** Individual payments. `full` = admin (buyer email/phone); authors see name and delivery state only. */
function payments(opts, { limit = 500 } = {}) {
  const s = scope(opts);
  return db.prepare(`SELECT o.id order_id, o.reference, o.paid_at, o.created_at, ${CHANNEL} channel, o.opay_order_no, o.bank_sender_name,
      u.full_name, u.email, u.phone, o.ship_state, o.ship_city, p.id product_id, p.title, p.format,
      oi.price_kobo, oi.author_earning_kobo, oi.commission_pct, ${STORE_SHARE} store_share, oi.download_count, a.pen_name
    ${BASE} LEFT JOIN authors a ON a.id = oi.author_id WHERE ${s.sql} ORDER BY o.paid_at DESC LIMIT ${Number(limit) || 500}`).all(...s.params);
}

/** Lifetime figures for one title (ignores the date window). */
function lifetime(productId, authorId = null) {
  const params = [productId];
  let extra = '';
  if (authorId) { extra = ' AND oi.author_id = ?'; params.push(authorId); }
  return db.prepare(`SELECT COUNT(*) units, COALESCE(SUM(oi.price_kobo),0) gross, COALESCE(SUM(oi.author_earning_kobo),0) royalties, MIN(o.paid_at) first_sale
    FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE oi.product_id = ? AND o.status = 'paid' AND o.admin_note IS NOT 'Admin test copy'${extra}`).get(...params);
}

function csvCell(v) {
  if (v == null) return '';
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function paymentsCsv(rows, { full }) {
  const naira = k => ((Number(k) || 0) / 100).toFixed(2);
  const head = ['Paid at (UTC)', 'Order', 'Title', 'Format', 'Buyer', ...(full ? ['Email', 'Phone', 'Paid from (bank sender)', 'OPay order no'] : []),
    'Delivery state', 'Payment method', 'Price (NGN)', 'Author royalty (NGN)', 'Store share (NGN)', 'Commission %', ...(full ? ['Author'] : [])];
  const lines = [head.join(',')];
  for (const r of rows) {
    lines.push([r.paid_at, r.reference, r.title, r.format === 'print' ? 'Printed' : 'Digital', r.full_name,
      ...(full ? [r.email, r.phone, r.bank_sender_name, r.opay_order_no && r.opay_order_no !== 'started' ? r.opay_order_no : ''] : []),
      r.ship_state || '', r.channel, naira(r.price_kobo), naira(r.author_earning_kobo), naira(r.store_share), r.commission_pct == null ? '' : r.commission_pct,
      ...(full ? [r.pen_name || 'Store'] : [])].map(csvCell).join(','));
  }
  return '﻿' + lines.join('\r\n');
}

function report(opts) {
  return {
    range: opts.range,
    k: summary(opts),
    series: series(opts),
    books: opts.productId ? [] : byBook(opts),
    methods: methods(opts),
    states: states(opts),
    weekdays: weekdays(opts),
  };
}

module.exports = { RANGES, parseRange, report, summary, series, byBook, methods, states, weekdays, payments, paymentsCsv, lifetime };
