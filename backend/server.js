'use strict';
// Above & Beyond Summit — registration intake service.
// Reads secrets from config.json (kept only on the droplet, never in the repo).
// Receives POST /api/register, saves a local backup, forwards to the CRM,
// and sends custom Resend emails (organizer notification + applicant confirmation).
const http = require('http'), https = require('https'), fs = require('fs'), path = require('path');
const DIR = __dirname;
const cfg = JSON.parse(fs.readFileSync(path.join(DIR, 'config.json'), 'utf8'));
const LOG = path.join(DIR, 'registrations.jsonl');
const SPAM_LOG = path.join(DIR, 'spam.jsonl');

// ---- Spam defenses ----
// 1) Content: URLs/link-bait don't belong in a person's name, phone, or firm.
const URLISH = /(https?:\/\/|www\.|\.ru\b|\.xyz\b|t\.me\/|bit\.ly)/i;
function looksLikeSpam(d) {
  const idFields = [d.name, d.organization, d.phone, d.title].map(v => String(v || ''));
  if (idFields.some(v => URLISH.test(v))) return 'url-in-identity-field';
  if (idFields.some(v => v.length > 120)) return 'oversized-field';
  const all = idFields.join(' ') + ' ' + String(d.special_requests || '');
  if (/(bonus|casino|bahis|freespin|deneme bonusu)/i.test(all)) return 'spam-keyword';
  const eName = String(d.name || '');
  if ((eName.match(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu) || []).length > 0) return 'emoji-in-name';
  return null;
}
// 2) Rate limit: max 3 registrations per IP per 10 minutes (in-memory).
const ipHits = new Map();
function rateLimited(ip) {
  if (!ip) return false;
  const now = Date.now(), windowMs = 10 * 60 * 1000;
  const hits = (ipHits.get(ip) || []).filter(t => now - t < windowMs);
  hits.push(now);
  ipHits.set(ip, hits);
  if (ipHits.size > 5000) ipHits.clear(); // crude memory guard
  return hits.length > 3;
}
// 3) Turnstile verification (enabled once cfg.turnstileSecret is set).
async function turnstileOk(token, ip) {
  if (!cfg.turnstileSecret) return true; // not configured yet — skip
  if (!token) return false;
  try {
    const r = await formPost('https://challenges.cloudflare.com/turnstile/v0/siteverify', {},
      { secret: cfg.turnstileSecret, response: String(token), remoteip: ip || '' });
    return !!JSON.parse(r.body).success;
  } catch (e) { console.error('turnstileErr', e); return true; } // fail open on CF outage
}

function post(urlStr, headers, bodyObj) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr), data = Buffer.from(JSON.stringify(bodyObj));
    const req = https.request({
      method: 'POST', hostname: u.hostname, port: 443, path: u.pathname + u.search,
      headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': data.length }, headers)
    }, (res) => { let b = ''; res.on('data', d => b += d); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    req.write(data); req.end();
  });
}

// Form-encoded POST (Stripe API uses application/x-www-form-urlencoded)
function formPost(urlStr, headers, fields) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr), data = Buffer.from(new URLSearchParams(fields).toString());
    const req = https.request({
      method: 'POST', hostname: u.hostname, port: 443, path: u.pathname + u.search,
      headers: Object.assign({ 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': data.length }, headers)
    }, (res) => { let b = ''; res.on('data', d => b += d); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    req.write(data); req.end();
  });
}

function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function fmt(v) {
  if (Array.isArray(v)) {
    if (v.length && typeof v[0] === 'object') return v.map(o => esc(Object.values(o).filter(Boolean).join(' — '))).join('<br>');
    return esc(v.join(', '));
  }
  if (v && typeof v === 'object') return esc(Object.entries(v).map(([k, val]) => k + ': ' + val).join(', '));
  return esc(v);
}

const GOLD = '#c8a24c', DARK = '#111111';
function shell(inner, brand, footer) {
  return '<div style="background:#f4f4f5;padding:24px 0;font-family:Helvetica,Arial,sans-serif;color:#1a1a1a;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto;background:#fff;border-radius:12px;overflow:hidden;border:1px solid #e5e5e5;">' +
    '<tr><td style="background:' + DARK + ';padding:22px 28px;"><div style="color:#fff;font-size:20px;font-weight:700;letter-spacing:1px;">ABOVE &amp; BEYOND <span style="color:' + GOLD + ';">' + (brand || 'SUMMIT') + '</span></div>' +
    '<div style="color:#9a9a9a;font-size:11px;letter-spacing:3px;text-transform:uppercase;margin-top:4px;">Mining · Investments · Opportunities</div></td></tr>' +
    '<tr><td style="padding:28px;">' + inner + '</td></tr>' +
    '<tr><td style="background:#fafafa;padding:18px 28px;border-top:1px solid #eee;color:#888;font-size:12px;">' + (footer || 'November 22–24, 2026 · Andaz Scottsdale Resort · Scottsdale, Arizona') + '<br>Presented by theDeepDive.ca</td></tr></table></div>';
}

function confirmHtml(d, co) {
  const name = esc(d.name || '');
  const opening = co ? 'Thank you for your application to present at' : 'Thank you for your interest in';
  const body = co
    ? "We've received your application. Presenting spaces are limited and allocated by review — a member of our team will be in touch personally to discuss availability, fees, and next steps. Submitting this registers your interest; your place will be confirmed once our team follows up with you."
    : "We've received your registration. If you haven't completed payment for your delegate pass (US$750 per attendee), you can do so securely at <a href=\"https://abovebeyondsummit.com/payment.html\">abovebeyondsummit.com/payment.html</a> — your registration is complete once payment is processed. Registrations are subject to review; if we're unable to accommodate you, your payment will be refunded in full.";
  return shell(
    '<p style="font-size:16px;margin:0 0 16px;">' + (name ? 'Hi ' + name + ',' : 'Hello,') + '</p>' +
    '<p style="font-size:15px;line-height:1.6;margin:0 0 16px;">' + opening + ' the <strong>Above &amp; Beyond Summit</strong>. ' + body + '</p>' +
    '<div style="background:#faf6ec;border-left:3px solid ' + GOLD + ';padding:14px 16px;margin:20px 0;font-size:14px;"><strong>Preferred hotel rate:</strong> $249/night (including resort fee, plus applicable taxes) at Andaz Scottsdale Resort, reserved for our delegates. <a href="https://www.hyatt.com/events/en-US/group-booking/PHXAZ/G-ABOV" style="color:' + GOLD + ';">Book your room here</a>.</div>' +
    '<p style="font-size:15px;line-height:1.6;margin:0 0 4px;">We look forward to connecting with you.</p><p style="font-size:15px;margin:0;">— The Above &amp; Beyond Summit Team</p>'
  );
}

function notifyHtml(d, co) {
  const rows = Object.entries(d).filter(([k]) => !['_honey', 'conference_id', 'source'].includes(k))
    .map(([k, v]) => '<tr><td style="padding:6px 10px;border-bottom:1px solid #eee;color:#666;font-size:13px;vertical-align:top;">' + esc(k) + '</td><td style="padding:6px 10px;border-bottom:1px solid #eee;font-size:13px;">' + fmt(v) + '</td></tr>').join('');
  return shell('<p style="font-size:16px;margin:0 0 6px;font-weight:700;">New ' + (co ? 'Company Application' : 'Investor Registration') + '</p><p style="font-size:13px;color:#888;margin:0 0 18px;">Submitted ' + esc(d.submitted_at || '') + '</p><table width="100%" style="border-collapse:collapse;">' + rows + '</table>');
}

function sendEmail(to, subject, html, replyTo) {
  return post('https://api.resend.com/emails', { 'Authorization': 'Bearer ' + cfg.resendKey }, { from: cfg.fromEmail, to: [to], subject: subject, html: html, reply_to: replyTo });
}

// Stripe Checkout: creates a session for the US$750 delegate pass.
// Promo codes (SUMMIT250/500/750) are entered on the Stripe-hosted page.
// Flip cfg.stripeTax to true in config.json once AZ tax registration is done.
const STRIPE_PRICE = 'price_1U2bXSK5aG5XdzTWLTBJszHJ';
// Partner pages may pre-apply one of these promo codes (server-side allowlist;
// the client only sends the code name, never the Stripe id).
const AUTO_PROMOS = {
  'VM500': 'promo_1UFzTSK5aG5XdzTWabwi2d7O', // VRIC Media / Jay Martin — $500 off, exp Oct 31
  'AZ400': 'promo_1UTVfbK5aG5XdzTWJUsDFaco'  // Scottsdale locals IG campaign — $400 off, exp Nov 1
};
const PROMO_CANCEL = { 'VM500': '/register-vric.html', 'AZ400': '/localspecial/' };
async function handleCheckout(d, res) {
  const qty = Math.max(1, Math.min(20, parseInt(d.quantity, 10) || 1));
  const site = cfg.siteUrl || 'https://abovebeyondsummit.com';
  const autoPromo = d.promo && AUTO_PROMOS[String(d.promo)];
  const fields = {
    'mode': 'payment',
    'line_items[0][price]': cfg.stripePrice || STRIPE_PRICE,
    'line_items[0][quantity]': String(qty),
    'line_items[0][adjustable_quantity][enabled]': 'true',
    'line_items[0][adjustable_quantity][minimum]': '1',
    'line_items[0][adjustable_quantity][maximum]': '20',
    'automatic_tax[enabled]': cfg.stripeTax ? 'true' : 'false',
    'success_url': site + '/payment-success.html?session_id={CHECKOUT_SESSION_ID}',
    'cancel_url': site + (autoPromo ? (PROMO_CANCEL[String(d.promo)] || '/payment.html') : '/payment.html')
  };
  // Stripe forbids combining a pre-applied discount with the promo-code box.
  if (autoPromo) fields['discounts[0][promotion_code]'] = autoPromo;
  else fields['allow_promotion_codes'] = 'true';
  if (d.email) fields['customer_email'] = String(d.email).slice(0, 200);
  try {
    const r = await formPost('https://api.stripe.com/v1/checkout/sessions',
      { 'Authorization': 'Basic ' + Buffer.from(cfg.stripeKey + ':').toString('base64') }, fields);
    const s = JSON.parse(r.body);
    if (r.status >= 200 && r.status < 300 && s.url) { res.writeHead(200); return res.end(JSON.stringify({ url: s.url })); }
    console.error('stripe', r.status, r.body.slice(0, 500));
    res.writeHead(502); return res.end(JSON.stringify({ error: 'Could not start checkout. Please try again or contact us.' }));
  } catch (e) {
    console.error('stripeErr', e);
    res.writeHead(502); return res.end(JSON.stringify({ error: 'Could not start checkout. Please try again or contact us.' }));
  }
}

// ---- David Morgan VIP Dinner: $295, hard cap of 12 seats ----
// Sold count comes from Stripe itself (paid checkout sessions tagged dmvip),
// so restarts/redeploys can't lose track. Small race window if two people
// pay at the same instant — worst case refund the 13th manually.
const VIP_PRICE = 'price_1U9pSyK5aG5XdzTWJLCpDDSb';
const VIP_LIMIT = 12;
const VIP_PROMO = 'promo_1U9pSxK5aG5XdzTWhA2LgiZ6'; // DM500 — $500 off, auto-applied

function stripeGet(path) {
  return new Promise((resolve, reject) => {
    const req2 = https.request({
      method: 'GET', hostname: 'api.stripe.com', port: 443, path: path,
      headers: { 'Authorization': 'Basic ' + Buffer.from(cfg.stripeKey + ':').toString('base64') }
    }, (r) => { let b = ''; r.on('data', d => b += d); r.on('end', () => resolve(JSON.parse(b))); });
    req2.on('error', reject);
    req2.setTimeout(15000, () => req2.destroy(new Error('timeout')));
    req2.end();
  });
}

async function vipSold() {
  let sold = 0, starting_after = '', pages = 0;
  while (pages++ < 5) {
    const q = '/v1/checkout/sessions?limit=100' + (starting_after ? '&starting_after=' + starting_after : '');
    const page = await stripeGet(q);
    if (!page.data) break;
    for (const s of page.data) {
      if (s.metadata && s.metadata.dmvip === '1' && s.payment_status === 'paid') sold += parseInt(s.metadata.qty || '1', 10);
    }
    if (!page.has_more) break;
    starting_after = page.data[page.data.length - 1].id;
  }
  return sold;
}

async function handleVipStatus(res) {
  try {
    const sold = await vipSold();
    res.writeHead(200); return res.end(JSON.stringify({ sold: sold, limit: VIP_LIMIT, remaining: Math.max(0, VIP_LIMIT - sold) }));
  } catch (e) {
    console.error('vipStatusErr', e);
    res.writeHead(502); return res.end(JSON.stringify({ error: 'Could not check availability.' }));
  }
}

async function handleVipCheckout(d, res) {
  try {
    const sold = await vipSold();
    const remaining = VIP_LIMIT - sold;
    if (remaining <= 0) { res.writeHead(409); return res.end(JSON.stringify({ error: 'Sold out — all 12 VIP dinner seats are taken.' })); }
    // One guest per checkout: $750 pass + $295 dinner − $500 DM500 = $545.
    const site = cfg.siteUrl || 'https://abovebeyondsummit.com';
    const fields = {
      'mode': 'payment',
      'line_items[0][price]': cfg.stripePrice || STRIPE_PRICE,
      'line_items[0][quantity]': '1',
      'line_items[1][price]': cfg.vipPrice || VIP_PRICE,
      'line_items[1][quantity]': '1',
      'discounts[0][promotion_code]': cfg.vipPromo || VIP_PROMO,
      'automatic_tax[enabled]': cfg.stripeTax ? 'true' : 'false',
      'metadata[dmvip]': '1',
      'metadata[qty]': '1',
      'expires_at': String(Math.floor(Date.now() / 1000) + 1800),
      'success_url': site + '/payment-success.html?session_id={CHECKOUT_SESSION_ID}',
      'cancel_url': site + '/vip-dinner.html'
    };
    if (d.email) fields['customer_email'] = String(d.email).slice(0, 200);
    const r = await formPost('https://api.stripe.com/v1/checkout/sessions',
      { 'Authorization': 'Basic ' + Buffer.from(cfg.stripeKey + ':').toString('base64') }, fields);
    const s = JSON.parse(r.body);
    if (r.status >= 200 && r.status < 300 && s.url) { res.writeHead(200); return res.end(JSON.stringify({ url: s.url, remaining: remaining })); }
    console.error('vipStripe', r.status, r.body.slice(0, 500));
    res.writeHead(502); return res.end(JSON.stringify({ error: 'Could not start checkout. Please try again or contact us.' }));
  } catch (e) {
    console.error('vipErr', e);
    res.writeHead(502); return res.end(JSON.stringify({ error: 'Could not start checkout. Please try again or contact us.' }));
  }
}

// ---- Free lunch/dinner events (landing pages like /feb2027) ----
// RSVPs are saved to rsvps.jsonl and emailed to the organizers with running seat counts.
// cfg.rsvpNotify (optional array) adds more organizer addresses on top of cfg.notifyEmail.
const RSVP_LOG = path.join(DIR, 'rsvps.jsonl');
const RSVP_EVENTS = {
  feb2027: {
    title: 'Protecting Your Wealth with Precious Metals',
    date: 'Wednesday, February 10, 2027',
    venue: 'MountainView Clubhouse',
    address: '38759 S. MountainView Blvd., SaddleBrooke, AZ 85739',
    sessions: { lunch: 'Lunch — 12 noon', dinner: 'Dinner — 6 pm' },
    phone: '520-576-0155'
  }
};

function rsvpTotals(eventId) {
  const t = {};
  try {
    fs.readFileSync(RSVP_LOG, 'utf8').split('\n').forEach(line => {
      if (!line) return;
      try { const r = JSON.parse(line); if (r.event === eventId) t[r.session] = (t[r.session] || 0) + (r.seats || 1); } catch (e) {}
    });
  } catch (e) {}
  return t;
}

function rsvpConfirmHtml(d, ev) {
  return shell(
    '<p style="font-size:16px;margin:0 0 16px;">Hi ' + esc(d.name) + ',</p>' +
    '<p style="font-size:15px;line-height:1.6;margin:0 0 16px;">Thank you for your RSVP — your seat request for <strong>' + esc(ev.title) + '</strong> has been received.</p>' +
    '<div style="background:#faf6ec;border-left:3px solid ' + GOLD + ';padding:14px 16px;margin:20px 0;font-size:14px;line-height:1.7;">' +
    '<strong>' + esc(ev.date) + '</strong><br>' + esc(ev.sessions[d.session]) + ' · ' + esc(d.seats) + (d.seats > 1 ? ' seats' : ' seat') + '<br>' +
    esc(ev.venue) + '<br>' + esc(ev.address) + '</div>' +
    '<p style="font-size:15px;line-height:1.6;margin:0 0 16px;">Free to attend — no purchase required. Wine and cocktails will also be available.</p>' +
    '<p style="font-size:15px;line-height:1.6;margin:0 0 16px;">Need to change or cancel? Call or text <a href="tel:+1' + ev.phone.replace(/\D/g, '') + '" style="color:' + GOLD + ';">' + esc(ev.phone) + '</a>.</p>' +
    '<p style="font-size:15px;margin:0;">— The Above &amp; Beyond Events Team</p>',
    'EVENTS', esc(ev.date) + ' · ' + esc(ev.venue) + ' · SaddleBrooke, Arizona');
}

function rsvpNotifyHtml(d, ev, totals) {
  const rows = [['Name', d.name], ['Session', ev.sessions[d.session]], ['Seats', d.seats], ['Phone', d.phone], ['Email', d.email || '—'], ['Heard about it', d.heard || '—'], ['Submitted', d.submitted_at]]
    .map(([k, v]) => '<tr><td style="padding:6px 10px;border-bottom:1px solid #eee;color:#666;font-size:13px;">' + k + '</td><td style="padding:6px 10px;border-bottom:1px solid #eee;font-size:13px;">' + esc(v) + '</td></tr>').join('');
  const tally = Object.keys(ev.sessions).map(k => esc(ev.sessions[k]) + ': <strong>' + (totals[k] || 0) + '</strong> seats').join('<br>');
  return shell('<p style="font-size:16px;margin:0 0 6px;font-weight:700;">New RSVP — ' + esc(ev.date) + '</p><table width="100%" style="border-collapse:collapse;margin:14px 0 20px;">' + rows + '</table>' +
    '<div style="background:#faf6ec;border-left:3px solid ' + GOLD + ';padding:14px 16px;font-size:14px;line-height:1.7;"><strong>Running totals</strong><br>' + tally + '</div>',
    'EVENTS', esc(ev.date) + ' · ' + esc(ev.venue));
}

async function handleRsvp(d, ip, res) {
  const ev = RSVP_EVENTS[String(d.event || '')];
  const spamReason = d._honey ? 'honeypot' : (rateLimited(ip) ? 'rate-limit' : looksLikeSpam(d));
  if (spamReason) {
    try { fs.appendFileSync(SPAM_LOG, JSON.stringify({ reason: spamReason, ip: ip, at: new Date().toISOString(), d: d }) + '\n'); } catch (e) {}
    res.writeHead(200); return res.end(JSON.stringify({ ok: true }));
  }
  const r = {
    event: String(d.event || ''),
    name: String(d.name || '').trim().slice(0, 120),
    phone: String(d.phone || '').trim().slice(0, 40),
    email: String(d.email || '').trim().slice(0, 200),
    session: String(d.session || ''),
    seats: parseInt(d.seats, 10),
    heard: String(d.heard || '').trim().slice(0, 120),
    submitted_at: new Date().toISOString()
  };
  if (!ev || !r.name || r.phone.replace(/\D/g, '').length < 7 || !ev.sessions[r.session] || !(r.seats >= 1 && r.seats <= 4) ||
      (r.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(r.email))) {
    res.writeHead(400); return res.end(JSON.stringify({ error: 'Please fill in your name, phone number, and choose lunch or dinner.' }));
  }
  try { fs.appendFileSync(RSVP_LOG, JSON.stringify(r) + '\n'); } catch (e) { console.error('rsvplog', e); }
  const totals = rsvpTotals(r.event);
  const subject = 'RSVP: ' + (r.session === 'lunch' ? 'Lunch' : 'Dinner') + ' Feb 10 — ' + r.name + ' (' + r.seats + ')';
  [cfg.notifyEmail].concat(cfg.rsvpNotify || []).forEach(to =>
    sendEmail(to, subject, rsvpNotifyHtml(r, ev, totals), r.email || cfg.replyTo).catch(e => console.error('rsvpNotify', e)));
  if (r.email) sendEmail(r.email, "You're on the list — " + ev.title, rsvpConfirmHtml(r, ev), cfg.replyTo).catch(e => console.error('rsvpConfirm', e));
  res.writeHead(200); res.end(JSON.stringify({ ok: true }));
}

http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.method === 'GET' && req.url.startsWith('/api/vip-status')) return handleVipStatus(res);
  const isRegister = req.url.startsWith('/api/register'), isCheckout = req.url.startsWith('/api/checkout'), isVip = req.url.startsWith('/api/vip-checkout'), isRsvp = req.url.startsWith('/api/rsvp');
  if (req.method !== 'POST' || (!isRegister && !isCheckout && !isVip && !isRsvp)) { res.writeHead(404); return res.end(JSON.stringify({ error: 'Not found' })); }
  let body = '';
  req.on('data', c => { body += c; if (body.length > 512000) req.destroy(); });
  req.on('end', async () => {
    let d;
    try { d = JSON.parse(body || '{}'); } catch { res.writeHead(400); return res.end(JSON.stringify({ error: 'Bad JSON' })); }
    if (isCheckout) return handleCheckout(d, res);
    if (isVip) return handleVipCheckout(d, res);
    const ip = req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (isRsvp) return handleRsvp(d, ip, res);
    const spamReason = d._honey ? 'honeypot' : (rateLimited(ip) ? 'rate-limit' : looksLikeSpam(d));
    if (spamReason) {
      try { fs.appendFileSync(SPAM_LOG, JSON.stringify({ reason: spamReason, ip: ip, at: new Date().toISOString(), d: d }) + '\n'); } catch (e) {}
      res.writeHead(200); return res.end(JSON.stringify({ ok: true })); // silent drop — don't teach the bot
    }
    if (!(await turnstileOk(d._ts_token, ip))) {
      res.writeHead(400); return res.end(JSON.stringify({ error: 'Verification failed — please refresh the page and try again.' }));
    }
    delete d._ts_token;
    if (!d.type || (!d.email && !d.organization)) { res.writeHead(400); return res.end(JSON.stringify({ error: 'Missing required fields' })); }
    delete d._honey;
    d.conference_id = cfg.conferenceId;
    d.source = d.source || 'abovebeyondsummit.com';
    d.submitted_at = d.submitted_at || new Date().toISOString();
    const co = d.type === 'company';
    try { fs.appendFileSync(LOG, JSON.stringify(d) + '\n'); } catch (e) { console.error('log', e); }
    post(cfg.crmUrl, { 'X-API-Key': cfg.crmKey }, d).then(r => { if (r.status < 200 || r.status >= 300) console.error('CRM', r.status, r.body); }).catch(e => console.error('CRMerr', e));
    sendEmail(cfg.notifyEmail, 'New ' + (co ? 'Company Application' : 'Investor Registration') + ' — ' + (d.name || d.organization || 'Summit'), notifyHtml(d, co), d.email || cfg.replyTo).catch(e => console.error('notify', e));
    if (d.email) sendEmail(d.email, co ? 'We received your Above & Beyond Summit application' : 'We received your Above & Beyond Summit request', confirmHtml(d, co), cfg.replyTo).catch(e => console.error('confirm', e));
    res.writeHead(200); res.end(JSON.stringify({ ok: true }));
  });
}).listen(cfg.port || 4100, '127.0.0.1', () => console.log('abovebeyond-api on ' + (cfg.port || 4100)));
