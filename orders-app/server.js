const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');

const CONFIG_PATH = path.join(__dirname, 'config.json');
const DATA_DIR = path.join(__dirname, 'data');
const ORDERS_PATH = path.join(DATA_DIR, 'orders.json');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(ORDERS_PATH)) fs.writeFileSync(ORDERS_PATH, '[]');

// Transparent-background cutout of the logo wordmark (no black signboard tile behind it).
const SLIP_LOGO_PATH = path.join(__dirname, 'public', 'images', 'logo-transparent.png');
const SLIP_WIDTH = 600;
// Header is just the logo, centered on the plain white slip background.
const SLIP_LOGO_WIDTH = 300;
const SLIP_HEADER_HEIGHT = 150;
const SLIP_PAD = 36;
const SLIP_X0 = SLIP_PAD;
const SLIP_X1 = SLIP_WIDTH - SLIP_PAD;
const SLIP_CW = SLIP_X1 - SLIP_X0;

const SLIP_RED = '#d81f26';
const SLIP_RED_DARK = '#b8161c';
const SLIP_GRAY_BG = '#f2f2f2';
const SLIP_GRAY_TEXT = '#6b7280';
const SLIP_DARK = '#1a1a1a';

function escapeXml(str) {
  return String(str || '').replace(/[<>&'"]/g, (c) => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;',
  }[c]));
}

// Splits a long note into lines that fit the slip width, since SVG <text> doesn't wrap on its own.
function wrapText(str, maxChars) {
  const words = String(str || '').split(/\s+/).filter(Boolean);
  const lines = [];
  let current = '';
  words.forEach((word) => {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length > maxChars && current) {
      lines.push(current);
      current = word;
    } else {
      current = candidate;
    }
  });
  if (current) lines.push(current);
  return lines;
}

// Simple Material-style icon paths (24x24 viewBox), drawn inline so no icon font is needed.
const SLIP_ICONS = {
  person: 'M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z',
  calendar: 'M19 4h-1V2h-2v2H8V2H6v2H5c-1.11 0-1.99.9-1.99 2L3 20a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6c0-1.1-.9-2-2-2zm0 16H5V9h14v11zM7 11h5v5H7v-5z',
  wallet: 'M21 18v1a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v1h-9a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h9zm-9-2h10V8H12v8zm4-2.5a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3z',
  pin: 'M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5z',
};
function slipIcon(name, x, y, size, color) {
  const s = size / 24;
  return `<g transform="translate(${x},${y}) scale(${s})"><path d="${SLIP_ICONS[name]}" fill="${color}"/></g>`;
}
function slipGlassesIcon(x, y, size, color) {
  const r = size * 0.32;
  const gap = size * 0.18;
  const cx1 = x + r;
  const cx2 = x + r * 2 + gap + r;
  const cy = y + r;
  return `<g>
    <circle cx="${cx1}" cy="${cy}" r="${r}" fill="none" stroke="${color}" stroke-width="${size * 0.09}"/>
    <circle cx="${cx2}" cy="${cy}" r="${r}" fill="none" stroke="${color}" stroke-width="${size * 0.09}"/>
    <line x1="${cx1 + r}" y1="${cy}" x2="${cx2 - r}" y2="${cy}" stroke="${color}" stroke-width="${size * 0.09}"/>
    <line x1="${cx1 - r}" y1="${cy - r * 0.3}" x2="${cx1 - r * 1.6}" y2="${cy - r * 0.9}" stroke="${color}" stroke-width="${size * 0.09}"/>
    <line x1="${cx2 + r}" y1="${cy - r * 0.3}" x2="${cx2 + r * 1.6}" y2="${cy - r * 0.9}" stroke="${color}" stroke-width="${size * 0.09}"/>
  </g>`;
}

// Builds the slip body (everything except the logo, which is composited on afterwards)
// as an SVG, so it renders crisply at any size without needing a headless browser.
// The canvas height grows to fit however many detail rows this particular order has.
function buildSlipSvg(order) {
  const rx = order.prescription || {};
  const dateStr = new Date(order.createdAt).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
  const parts = [];
  let y = SLIP_HEADER_HEIGHT;
  const X0 = SLIP_X0, X1 = SLIP_X1, CW = SLIP_CW;

  function text(x, value, { size = 18, weight = 400, color = SLIP_DARK, anchor = 'start' } = {}) {
    parts.push(
      `<text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" text-anchor="${anchor}" fill="${color}" font-family="Arial, sans-serif">${escapeXml(value)}</text>`
    );
  }
  function hline(x1, x2, color, width) {
    parts.push(`<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${color}" stroke-width="${width}"/>`);
  }
  function rect(x, w, h, fill, rxCorner = 0) {
    parts.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}" rx="${rxCorner}" ry="${rxCorner}"/>`);
  }

  // Branch name flanked by short red lines
  y += 34;
  const branchLabel = `${order.branch} Branch`;
  const branchWidth = branchLabel.length * 10.5;
  text(SLIP_WIDTH / 2, branchLabel, { size: 19, weight: 700, color: SLIP_DARK, anchor: 'middle' });
  hline(X0, SLIP_WIDTH / 2 - branchWidth / 2 - 14, SLIP_RED, 2);
  hline(SLIP_WIDTH / 2 + branchWidth / 2 + 14, X1, SLIP_RED, 2);

  y += 18;
  hline(X0, X1, SLIP_RED, 2);

  // Customer / Order Date row with icons
  y += 10;
  const rowTop = y;
  const midX = SLIP_WIDTH / 2;
  y += 24;
  parts.push(slipIcon('person', X0, rowTop, 24, SLIP_DARK));
  text(X0 + 32, 'Customer', { size: 14, color: SLIP_GRAY_TEXT });
  y += 26;
  const nameLen = String(order.customerName || '').length;
  const nameSize = nameLen > 22 ? 15 : nameLen > 16 ? 17 : 21;
  text(X0 + 32, order.customerName, { size: nameSize, weight: 700, color: SLIP_DARK });

  const y2 = rowTop + 24;
  parts.push(slipIcon('calendar', midX + 28, rowTop, 22, SLIP_DARK));
  const savedY = y;
  y = y2;
  text(midX + 58, 'Order Date', { size: 14, color: SLIP_GRAY_TEXT });
  y = y2 + 26;
  text(midX + 58, dateStr, { size: 21, weight: 700, color: SLIP_DARK, anchor: 'start' });
  y = Math.max(y, savedY);

  parts.push(`<line x1="${midX}" y1="${rowTop - 4}" x2="${midX}" y2="${y - 6}" stroke="#ddd" stroke-width="1.5"/>`);

  y += 18;
  hline(X0, X1, SLIP_RED, 2);

  // Eye table
  const col0w = CW * 0.3;
  const colw = (CW - col0w) / 3;
  const cx0 = X0, cx1 = X0 + col0w, cx2 = cx1 + colw, cx3 = cx2 + colw, cx4 = X1;

  const headerH = 42;
  rect(X0, CW, headerH, SLIP_RED);
  y += headerH - 13;
  text(cx0 + 16, 'EYE', { size: 15, weight: 700, color: '#fff' });
  text((cx1 + cx2) / 2, 'SPH', { size: 15, weight: 700, color: '#fff', anchor: 'middle' });
  text((cx2 + cx3) / 2, 'CYL', { size: 15, weight: 700, color: '#fff', anchor: 'middle' });
  text((cx3 + cx4) / 2, 'AXIS', { size: 15, weight: 700, color: '#fff', anchor: 'middle' });
  y += 13;

  const dataRowH = 46;
  [
    ['Right (OD)', rx.r_sph, rx.r_cyl, rx.r_axis, SLIP_GRAY_BG],
    ['Left (OS)', rx.l_sph, rx.l_cyl, rx.l_axis, '#ffffff'],
  ].forEach(([label, sph, cyl, axis, bg]) => {
    rect(X0, CW, dataRowH, bg);
    y += dataRowH / 2 + 7;
    text(cx0 + 16, label, { size: 18, weight: 700, color: SLIP_DARK });
    text((cx1 + cx2) / 2, sph || '-', { size: 18, anchor: 'middle', color: SLIP_DARK });
    text((cx2 + cx3) / 2, cyl || '-', { size: 18, anchor: 'middle', color: SLIP_DARK });
    text((cx3 + cx4) / 2, axis || '-', { size: 18, anchor: 'middle', color: SLIP_DARK });
    y += dataRowH / 2 - 7;
  });

  // ADD banner
  y += 14;
  const addH = 44;
  rect(X0, CW, addH, SLIP_GRAY_BG, 6);
  y += addH / 2 + 7;
  text(X0 + 16, 'ADD', { size: 18, weight: 700, color: SLIP_DARK });
  text(X1 - 16, rx.add || '-', { size: 18, weight: 700, color: SLIP_DARK, anchor: 'end' });
  y += addH / 2 - 7 + 30;

  // Lens & Frame Details section
  const hasFrameSection = order.frameType || (order.coating && order.coating.length) || order.lensType || order.notes;
  if (hasFrameSection) {
    parts.push(slipGlassesIcon(X0, y - 17, 22, SLIP_RED));
    text(X0 + 48, 'Lens & Frame Details', { size: 18, weight: 700, color: SLIP_DARK });
    const titleWidth = 48 + 'Lens & Frame Details'.length * 10.2;
    hline(X0 + titleWidth + 10, X1, SLIP_RED, 1.5);
    y += 36;

    function detailRow(label, value) {
      text(X0, label, { size: 17, color: SLIP_GRAY_TEXT });
      text(X0 + 155, ':', { size: 17, color: SLIP_GRAY_TEXT });
      text(X0 + 175, value, { size: 18, weight: 700, color: SLIP_DARK });
      y += 32;
    }
    if (order.frameType) detailRow('Frame Type', order.frameType);
    if (order.coating && order.coating.length) {
      const c = order.coating
        .map((x) => (x === 'Others' && order.coatingOther ? `Others (${order.coatingOther})` : x))
        .join(', ');
      detailRow('Coating', c);
    }
    if (order.lensType) {
      const l = order.lensType === 'Others' && order.lensTypeOther ? `Others (${order.lensTypeOther})` : order.lensType;
      detailRow('Lens Type', l);
    }
    if (order.notes) {
      const lines = wrapText(order.notes, 32);
      text(X0, 'Note', { size: 17, color: SLIP_GRAY_TEXT });
      text(X0 + 155, ':', { size: 17, color: SLIP_GRAY_TEXT });
      text(X0 + 175, lines[0], { size: 18, weight: 700, color: SLIP_DARK });
      y += 32;
      for (let i = 1; i < lines.length; i++) {
        text(X0 + 175, lines[i], { size: 18, weight: 700, color: SLIP_DARK });
        y += 28;
      }
    }
    y += 6;
  }

  // Payment box
  if (order.totalAmount || order.advance) {
    y += 8;
    const boxH = (order.totalAmount ? 40 : 0) + (order.advance ? 40 : 0) + 20;
    rect(X0, CW, boxH, SLIP_GRAY_BG, 8);
    y += 30;
    if (order.totalAmount) {
      text(X0 + 18, 'Total Amount', { size: 17, color: SLIP_GRAY_TEXT });
      text(X1 - 18, `₹${order.totalAmount.toLocaleString('en-IN')}`, { size: 21, weight: 700, color: SLIP_DARK, anchor: 'end' });
      y += 40;
    }
    if (order.advance) {
      text(X0 + 18, 'Advance Paid', { size: 17, color: SLIP_GRAY_TEXT });
      text(X1 - 18, `₹${order.advance.toLocaleString('en-IN')}`, { size: 21, weight: 700, color: SLIP_DARK, anchor: 'end' });
      y += 20;
    }
    y += 20;

    // Balance due banner
    const balH = 54;
    rect(X0, CW, balH, SLIP_RED_DARK, 8);
    parts.push(slipIcon('wallet', X0 + 18, y + balH / 2 - 13, 26, '#ffffff'));
    y += balH / 2 + 7;
    text(X0 + 54, 'BALANCE DUE', { size: 17, weight: 700, color: '#ffffff' });
    const bal = order.balance ?? (order.totalAmount || 0) - (order.advance || 0);
    text(X1 - 18, `₹${bal.toLocaleString('en-IN')}`, { size: 24, weight: 700, color: '#ffffff', anchor: 'end' });
    y += balH / 2 - 7 + 25;
  }

  // Footer
  y += 10;
  hline(X0, X1, SLIP_RED, 1.5);
  y += 30;
  parts.push(slipIcon('pin', X0, y - 17, 20, SLIP_RED));
  text(X0 + 26, 'Dariyapur & Kasba, Sultanpur', { size: 14, color: SLIP_GRAY_TEXT });
  const leftFooterW = 26 + 'Dariyapur & Kasba, Sultanpur'.length * 7.3;
  parts.push(
    `<line x1="${X0 + leftFooterW + 14}" y1="${y - 14}" x2="${X0 + leftFooterW + 14}" y2="${y + 4}" stroke="#ddd" stroke-width="1.5"/>`
  );
  text(X0 + leftFooterW + 30, 'Keep this slip for your records', { size: 14, color: SLIP_GRAY_TEXT });

  const height = y + 30;
  return {
    height,
    svg: `<svg width="${SLIP_WIDTH}" height="${height}" viewBox="0 0 ${SLIP_WIDTH} ${height}" xmlns="http://www.w3.org/2000/svg"><rect width="${SLIP_WIDTH}" height="${height}" fill="#ffffff"/>${parts.join('')}</svg>`,
  };
}

// Renders the full slip: the SVG body, with the transparent-background logo composited
// on top of the plain white header.
async function renderSlipPng(order) {
  const { svg } = buildSlipSvg(order);
  let img = sharp(Buffer.from(svg));

  if (fs.existsSync(SLIP_LOGO_PATH)) {
    const logoBuffer = await sharp(SLIP_LOGO_PATH).resize({ width: SLIP_LOGO_WIDTH }).toBuffer();
    const logoMeta = await sharp(logoBuffer).metadata();
    const logoWidth = logoMeta.width || SLIP_LOGO_WIDTH;
    const logoHeight = logoMeta.height || 90;
    const top = Math.max(Math.round((SLIP_HEADER_HEIGHT - logoHeight) / 2), 4);
    const left = Math.round((SLIP_WIDTH - logoWidth) / 2);
    img = img.composite([{ input: logoBuffer, top, left }]);
  }

  return img.png().toBuffer();
}

function loadConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
}

function loadOrders() {
  return JSON.parse(fs.readFileSync(ORDERS_PATH, 'utf8'));
}

function saveOrders(orders) {
  fs.writeFileSync(ORDERS_PATH, JSON.stringify(orders, null, 2));
}

function normalizePhone(raw) {
  let digits = String(raw).replace(/\D/g, '');
  if (digits.length === 10) digits = '91' + digits;
  if (digits.length === 11 && digits.startsWith('0')) digits = '91' + digits.slice(1);
  return digits;
}

async function sendTemplate(toRaw, templateName, bodyParams, headerImageUrl) {
  const config = loadConfig();
  const to = normalizePhone(toRaw);
  const url = `https://graph.facebook.com/v21.0/${config.phoneNumberId}/messages`;
  const components = [
    {
      type: 'body',
      parameters: bodyParams.map((text) => ({ type: 'text', text: String(text) })),
    },
  ];
  if (headerImageUrl) {
    components.unshift({
      type: 'header',
      parameters: [{ type: 'image', image: { link: headerImageUrl } }],
    });
  }
  const payload = {
    messaging_product: 'whatsapp',
    to,
    type: 'template',
    template: {
      name: templateName,
      language: { code: config.templateLanguage || 'en_US' },
      components,
    },
  };

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.accessToken}`,
      },
      body: JSON.stringify(payload),
    });
    const json = await res.json();
    if (!res.ok) {
      console.error('WhatsApp send failed:', JSON.stringify(json));
      return { ok: false, error: json };
    }
    return { ok: true, result: json };
  } catch (err) {
    console.error('WhatsApp send error:', err);
    return { ok: false, error: String(err) };
  }
}

const GOOGLE_CREDS_PATH = path.join(__dirname, 'google-credentials.json');
let cachedGoogleToken = null; // { token, expiresAt }

function base64url(input) {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Exchanges the service-account key for a short-lived Google API access token.
async function getGoogleAccessToken() {
  if (cachedGoogleToken && cachedGoogleToken.expiresAt > Date.now() + 60000) {
    return cachedGoogleToken.token;
  }
  if (!fs.existsSync(GOOGLE_CREDS_PATH)) return null;
  const creds = JSON.parse(fs.readFileSync(GOOGLE_CREDS_PATH, 'utf8'));

  const header = { alg: 'RS256', typ: 'JWT' };
  const now = Math.floor(Date.now() / 1000);
  const claim = {
    iss: creds.client_email,
    scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  };
  const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claim))}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  const signature = signer.sign(creds.private_key).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const jwt = `${unsigned}.${signature}`;

  try {
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: jwt,
      }),
    });
    const json = await res.json();
    if (!res.ok) {
      console.error('Google auth failed:', JSON.stringify(json));
      return null;
    }
    cachedGoogleToken = { token: json.access_token, expiresAt: Date.now() + json.expires_in * 1000 };
    return json.access_token;
  } catch (err) {
    console.error('Google auth error:', err);
    return null;
  }
}

// Appends one row to the Google Sheet order log. Never throws -- a Sheets outage
// should never block an order from being placed or a WhatsApp message from sending.
async function logToSheet(order) {
  try {
    const config = loadConfig();
    const sheetId = config.googleSheetId;
    if (!sheetId) return;
    const token = await getGoogleAccessToken();
    if (!token) return;

    const rx = order.prescription || {};
    const coatingList = Array.isArray(order.coating) ? order.coating.slice() : [];
    const coatingDisplay = coatingList
      .map((c) => (c === 'Others' && order.coatingOther ? `Others (${order.coatingOther})` : c))
      .join(', ');
    const lensTypeDisplay =
      order.lensType === 'Others' && order.lensTypeOther
        ? `Others (${order.lensTypeOther})`
        : order.lensType || '';
    const row = [
      order.id,
      order.branch,
      order.customerName,
      order.phone,
      rx.r_sph || '',
      rx.r_cyl || '',
      rx.r_axis || '',
      rx.l_sph || '',
      rx.l_cyl || '',
      rx.l_axis || '',
      rx.add || '',
      new Date().toISOString(),
      order.frameType || '',
      coatingDisplay,
      lensTypeDisplay,
      order.totalAmount ?? '',
      order.advance ?? '',
      order.balance ?? '',
      order.notes || '',
    ];

    const url = `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Sheet1!A1:append?valueInputOption=USER_ENTERED`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ values: [row] }),
    });
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      console.error('Sheet append failed:', JSON.stringify(errJson));
    }
  } catch (err) {
    console.error('Sheet append error:', err);
  }
}

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Protects the staff order-management endpoints with a simple 4-digit code.
// The customer-facing /api/prescription lookup is intentionally NOT behind this.
function checkPin(req, res, next) {
  const config = loadConfig();
  const required = config.staffPin;
  if (!required) return next(); // no pin configured yet -> don't lock anyone out
  const provided = req.headers['x-pin'] || req.query.pin;
  if (String(provided) !== String(required)) {
    return res.status(401).json({ error: 'Invalid access code' });
  }
  next();
}

// Return branch list (no secrets) so the frontend can build the branch selector.
app.get('/api/config', (req, res) => {
  const config = loadConfig();
  res.json({ branches: Object.keys(config.branches) });
});

// List orders. ?branch=Dariyapur|Kasba  (omit or "All" for combined view)
app.get('/api/orders', checkPin, (req, res) => {
  const orders = loadOrders();
  const branch = req.query.branch;
  const filtered = !branch || branch === 'All' ? orders : orders.filter((o) => o.branch === branch);
  filtered.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json(filtered);
});

// Create a new order. Normally starts as 'placed' and sends order_placed, but staff
// can also create an order that's already 'ready' or already 'collected' (e.g. logging
// a walk-in that was handed over on the spot) via initialStatus — the matching WhatsApp
// template is sent for whichever status is chosen, and the order is still logged to the
// Google Sheet exactly once, right here at creation, no matter which status it starts at.
app.post('/api/orders', checkPin, async (req, res) => {
  const { branch, customerName, phone, prescription } = req.body;
  const initialStatus = ['placed', 'ready', 'collected'].includes(req.body.initialStatus)
    ? req.body.initialStatus
    : 'placed';
  if (!branch || !customerName || !phone) {
    return res.status(400).json({ error: 'branch, customerName and phone are required' });
  }
  const config = loadConfig();
  if (!config.branches[branch]) {
    return res.status(400).json({ error: 'Unknown branch' });
  }

  // Frame type: single choice. Coating: multiple choices (e.g. both Bluecut + Photochromic).
  // Lens type: single choice, only meaningful when there's an ADD power.
  const frameType = ['Sheet', 'Metal', 'Half Frame', 'Rimless', 'Only Lens'].includes(req.body.frameType)
    ? req.body.frameType
    : '';
  const coating = Array.isArray(req.body.coating)
    ? req.body.coating.filter((c) => ['Hardcoat', 'Bluecut', 'Photochromic', 'Others'].includes(c))
    : [];
  const coatingOther = coating.includes('Others') ? String(req.body.coatingOther || '').trim() : '';
  const lensType = ['Bifocal', 'Progressive', 'Others'].includes(req.body.lensType) ? req.body.lensType : '';
  const lensTypeOther = lensType === 'Others' ? String(req.body.lensTypeOther || '').trim() : '';

  const totalAmount = Number(req.body.totalAmount) || 0;
  const advance = Number(req.body.advance) || 0;
  const balance = totalAmount - advance;
  const notes = String(req.body.notes || '').trim();

  const now = new Date().toISOString();
  const order = {
    id: crypto.randomUUID(),
    branch,
    customerName,
    phone,
    prescription: prescription || {},
    frameType,
    coating,
    coatingOther,
    lensType,
    lensTypeOther,
    totalAmount,
    advance,
    balance,
    notes,
    status: initialStatus,
    createdAt: now,
    readyAt: initialStatus === 'ready' || initialStatus === 'collected' ? now : null,
    collectedAt: initialStatus === 'collected' ? now : null,
  };

  const orders = loadOrders();
  orders.push(order);
  saveOrders(orders);

  let sendResult;
  if (initialStatus === 'ready') {
    sendResult = await sendTemplate(phone, 'order_ready', [customerName, branch]);
  } else if (initialStatus === 'collected') {
    const reviewLink = (config.branches[branch] || {}).reviewLink || '';
    sendResult = await sendTemplate(phone, 'order_thankyou', [reviewLink]);
  } else {
    // Once Meta approves the image-header version of order_placed, flip
    // slipImageEnabled to true in config.json -- until then this stays off so the
    // currently-live (text-only) template keeps working without interruption.
    let headerImageUrl;
    if (config.slipImageEnabled && config.publicBaseUrl) {
      headerImageUrl = `${config.publicBaseUrl}/api/orders/${order.id}/slip.png`;
    }
    sendResult = await sendTemplate(phone, 'order_placed', [customerName, branch], headerImageUrl);
  }

  logToSheet(order);
  res.json({ order, whatsapp: sendResult });
});

// Customer-facing: fetch the generated prescription slip as an image, used both as
// the WhatsApp template's header image and (optionally) viewable directly.
app.get('/api/orders/:id/slip.png', async (req, res) => {
  const orders = loadOrders();
  const order = orders.find((o) => o.id === req.params.id);
  if (!order) return res.status(404).send('Not found');
  try {
    const png = await renderSlipPng(order);
    res.set('Content-Type', 'image/png');
    res.set('Cache-Control', 'public, max-age=86400');
    res.send(png);
  } catch (err) {
    console.error('Slip image generation failed:', err);
    res.status(500).send('Error generating slip image');
  }
});

// Mark an order as ready -> sends order_ready template
app.post('/api/orders/:id/ready', checkPin, async (req, res) => {
  const orders = loadOrders();
  const order = orders.find((o) => o.id === req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });

  order.status = 'ready';
  order.readyAt = new Date().toISOString();
  saveOrders(orders);

  const sendResult = await sendTemplate(order.phone, 'order_ready', [order.customerName, order.branch]);
  res.json({ order, whatsapp: sendResult });
});

// Mark an order as collected -> sends order_thankyou template with branch's review link
app.post('/api/orders/:id/collected', checkPin, async (req, res) => {
  const orders = loadOrders();
  const order = orders.find((o) => o.id === req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });

  const config = loadConfig();
  const reviewLink = (config.branches[order.branch] || {}).reviewLink || '';

  order.status = 'collected';
  order.collectedAt = new Date().toISOString();
  saveOrders(orders);

  const sendResult = await sendTemplate(order.phone, 'order_thankyou', [reviewLink]);
  res.json({ order, whatsapp: sendResult });
});

// Customer-facing lookup: find the most recent order for a phone number (across all branches)
// Allows cross-origin requests from the main website, since the prescription page lives there.
app.get('/api/prescription', (req, res) => {
  res.set('Access-Control-Allow-Origin', 'https://shivamopticals.co.in');
  const rawPhone = req.query.phone;
  if (!rawPhone) return res.status(400).json({ error: 'phone is required' });
  const target = normalizePhone(rawPhone);
  if (target.length < 12) return res.status(400).json({ error: 'Please enter a valid 10-digit number' });

  const orders = loadOrders();
  const matches = orders.filter((o) => normalizePhone(o.phone) === target);
  if (!matches.length) {
    return res.status(404).json({ error: 'No order found for this number' });
  }
  matches.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json(matches[0]);
});

// Delete an order (for fixing mistaken entries)
app.delete('/api/orders/:id', checkPin, (req, res) => {
  let orders = loadOrders();
  const before = orders.length;
  orders = orders.filter((o) => o.id !== req.params.id);
  saveOrders(orders);
  res.json({ deleted: before - orders.length });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Shivam Opticals order app listening on port ${PORT}`);
});
