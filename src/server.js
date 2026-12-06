// Intranet Starkum — Cloudflare Worker (archivo único, sin dependencias)
// Bindings: DB (D1), FILES (R2), AI (Workers AI), EMAIL (send_email)
// Variables: ADMIN_EMAIL, MAIL_FROM, AI_MODEL (opcional), ANTHROPIC_API_KEY (secreto, opcional),
//            CLAUDE_MODEL, CLAUDE_MONTHLY_CAP_USD, DEV ("1" solo en pruebas locales)

const SCHEMA = __SCHEMA__;
const APP_HTML = __APP_HTML__;
const APP_VERSION = __APP_VERSION__;

const STORAGE_FREE_BYTES = 10 * 1024 ** 3;
const SESSION_DAYS = 30;
const MAX_UPLOAD = 50 * 1024 * 1024;
const MAX_EMAIL_BYTES = 3.5 * 1024 * 1024; // el correo de Cloudflare acepta 5 MiB por mensaje, adjuntos incluidos
const MAX_EMAIL_FILES = 30;
const MIGRATIONS = [
  "ALTER TABLE invoices ADD COLUMN supplier_phone TEXT", "ALTER TABLE invoices ADD COLUMN supplier_email TEXT", "ALTER TABLE invoices ADD COLUMN supplier_website TEXT",
  "ALTER TABLE suppliers ADD COLUMN address TEXT", "ALTER TABLE suppliers ADD COLUMN tax_id TEXT",
  ...["status", "status_by", "amazon_policy", "amazon_note", "location", "risk", "risk_note", "priority", "decision", "director_note", "draft_text", "draft_condition", "draft_channel", "source", "source_updated"].map((c) => `ALTER TABLE suppliers ADD COLUMN ${c} TEXT`),
  "ALTER TABLE suppliers ADD COLUMN contact_order INTEGER",
  "ALTER TABLE cards ADD COLUMN card_type TEXT NOT NULL DEFAULT 'credito'",
  "ALTER TABLE invoices ADD COLUMN card_id TEXT", "ALTER TABLE invoices ADD COLUMN card_last4 TEXT", "ALTER TABLE invoices ADD COLUMN lot_id TEXT",
  "UPDATE money_moves SET kind = 'retiro' WHERE kind = 'transferencia' AND category = 'Retiro del dueño'",
  "UPDATE money_moves SET kind = 'aporte' WHERE kind = 'transferencia' AND category = 'Aporte del dueño'",
  "ALTER TABLE subscriptions ADD COLUMN platform_ids TEXT NOT NULL DEFAULT '[]'",
  "ALTER TABLE invoices ADD COLUMN sub_id TEXT",
  "ALTER TABLE company_docs ADD COLUMN card_id TEXT",
  "ALTER TABLE cards ADD COLUMN balance REAL", "ALTER TABLE cards ADD COLUMN balance_at TEXT", "ALTER TABLE cards ADD COLUMN sfin_id TEXT", "ALTER TABLE cards ADD COLUMN currency TEXT",
  "ALTER TABLE bank_lines ADD COLUMN category TEXT", "ALTER TABLE bank_lines ADD COLUMN ext_id TEXT", "ALTER TABLE bank_lines ADD COLUMN pending INTEGER NOT NULL DEFAULT 0",
  "CREATE INDEX IF NOT EXISTS bank_ext ON bank_lines(ext_id)",
  "ALTER TABLE cards ADD COLUMN others_money INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE bank_lines ADD COLUMN cat_manual INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE cards ADD COLUMN available REAL", "ALTER TABLE cards ADD COLUMN bank_balance_at TEXT", "ALTER TABLE cards ADD COLUMN hide_summary INTEGER NOT NULL DEFAULT 0", "ALTER TABLE cards ADD COLUMN balance_manual INTEGER NOT NULL DEFAULT 0", "ALTER TABLE cards ADD COLUMN pay_ref TEXT", "ALTER TABLE cards ADD COLUMN feed_dupe_of TEXT", "ALTER TABLE cards ADD COLUMN money_owner TEXT", "ALTER TABLE bank_lines ADD COLUMN owner TEXT", "ALTER TABLE users ADD COLUMN access TEXT",
  "CREATE TABLE IF NOT EXISTS spaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, person TEXT NOT NULL, created_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS space_cards (space_id TEXT NOT NULL, card_id TEXT NOT NULL, hidden INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (space_id, card_id))",
  "CREATE TABLE IF NOT EXISTS p_rules (id TEXT PRIMARY KEY, pattern TEXT NOT NULL UNIQUE, category TEXT NOT NULL, created_at TEXT NOT NULL)",
  "INSERT OR IGNORE INTO entities (id, name, country, details) VALUES ('personal', 'Personal', 'Solo para ti', '{}')",
  "UPDATE suppliers SET kind = 'Herramientas/Suscripciones', status = COALESCE(NULLIF(status,'investigar'), 'activo') WHERE id IN (SELECT supplier_id FROM invoices WHERE kind = 'suscripción' AND supplier_id IS NOT NULL) AND COALESCE(kind, 'Otro') = 'Otro'",
  "UPDATE subscriptions SET platform_ids = COALESCE((SELECT json_group_array(p.id) FROM platforms p WHERE p.business_id = subscriptions.business_id), '[]') WHERE business_id IS NOT NULL AND platform_ids = '[]'",
];
const MOVE_KINDS = ["ingreso", "gasto", "retiro", "aporte", "transferencia"];
const LOGO_URL = "https://starkumholdings.com/wp-content/uploads/2026/08/starkum-holdings-logo.png";
const FOLDERS = ["Legales", "Fiscales", "Bancarios", "Licencias y permisos", "Contratos", "Impuestos por año"];

// ---------- utilidades ----------
const now = () => new Date().toISOString();
const uid = () => crypto.randomUUID();
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-app-version": APP_VERSION, ...headers } });
const fail = (msg, status = 400) => json({ error: msg }, status);
async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function pinHash(pin, salt) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations: 100000 }, k, 256);
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function randomHex(bytes) {
  const a = new Uint8Array(bytes); crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const normEmail = (e) => String(e || "").trim().toLowerCase();
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const num = (v) => { if (v === null || v === undefined || v === "") return null; const n = Number(String(v).replace(/[^0-9.\-]/g, "")); return Number.isFinite(n) ? n : null; };
const isoDate = (v) => { if (!v) return null; const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${m[1]}-${m[2]}-${m[3]}` : null; };
function cookie(req, name) {
  const c = req.headers.get("cookie") || "";
  const m = c.match(new RegExp("(?:^|; )" + name + "=([^;]+)"));
  return m ? decodeURIComponent(m[1]) : null;
}
function b64(bytes) {
  let s = ""; const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  return btoa(s);
}

// ---------- base de datos ----------
let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  const stmts = SCHEMA.split(";").map((s) => s.trim()).filter(Boolean).map((s) => env.DB.prepare(s));
  await env.DB.batch(stmts);
  for (const m of MIGRATIONS) { try { await env.DB.prepare(m).run(); } catch { /* la columna ya existe */ } }
  const seeded = await env.DB.prepare("SELECT value FROM settings WHERE key='seeded'").first();
  if (!seeded) await seed(env);
  const admin = normEmail(env.ADMIN_EMAIL);
  if (admin) {
    await env.DB.prepare("INSERT OR IGNORE INTO users (email, name, role, active, created_at) VALUES (?, ?, 'admin', 1, ?)").bind(admin, "Administrador", now()).run();
    await env.DB.prepare("INSERT OR IGNORE INTO recipients (email, label, created_at) VALUES (?, 'Correo principal', ?)").bind(admin, now()).run();
  }
  await backfillSuppliers(env);
  await seedTools(env);
  await backfillStatements(env);
  await seedBrand(env);
  schemaReady = true;
}
async function seed(env) {
  const t = now();
  const q = [];
  q.push(env.DB.prepare("INSERT OR IGNORE INTO entities (id, name, country, details) VALUES (?,?,?,?)").bind("llc", "Starkum Holdings LLC", "EE. UU.", JSON.stringify({ Estado: "Illinois", Tributación: "Disregarded entity · Schedule C", EIN: "" })));
  q.push(env.DB.prepare("INSERT OR IGNORE INTO entities (id, name, country, details) VALUES (?,?,?,?)").bind("sas", "Starkum Group SAS", "Colombia", JSON.stringify({ Registro: "Cámara de Comercio de Bogotá", NIT: "" })));
  const biz = [
    ["amazon", "Amazon", "llc", "reventa", "activo", "Wholesale + FBA · arbitraje", 1],
    ["dropshipping", "Dropshipping", null, "tienda", "pausa", "Tienda Shopify", 2],
  ];
  for (const b of biz) q.push(env.DB.prepare("INSERT OR IGNORE INTO businesses (id, name, entity_id, kind, status, description, sort, created_at) VALUES (?,?,?,?,?,?,?,?)").bind(...b, t));
  const plats = [
    ["amazon-us", "Amazon US", "EE. UU.", "amazon", "por_conectar"], ["shopify", "Shopify", "Tienda propia", "dropshipping", "por_conectar"],
    ["walmart", "Walmart", "EE. UU.", null, "sin_cuenta"], ["ebay", "eBay", "EE. UU.", null, "sin_cuenta"],
    ["etsy", "Etsy", "Global", null, "sin_cuenta"], ["tiktok-shop", "TikTok Shop", "EE. UU.", null, "sin_cuenta"],
    ["mercadolibre", "Mercado Libre", "Latinoamérica", null, "sin_cuenta"], ["woocommerce", "WooCommerce", "Tienda propia", null, "sin_cuenta"],
  ];
  plats.forEach((p, i) => q.push(env.DB.prepare("INSERT OR IGNORE INTO platforms (id, name, region, business_id, status, sort) VALUES (?,?,?,?,?,?)").bind(...p, i)));
  q.push(env.DB.prepare("INSERT OR IGNORE INTO suppliers (id, business_id, name, kind, notes, created_at) VALUES (?,?,?,?,?,?)").bind("tiendas-fisicas", "amazon", "Tiendas físicas (arbitraje)", "Arbitraje", "Recibos de compras en tiendas", t));
  q.push(env.DB.prepare("INSERT OR IGNORE INTO deadlines (id, title, entity_id, due_on, notes, created_at) VALUES (?,?,?,?,?,?)").bind(uid(), "Impuesto estimado IRS (4.º trimestre)", "llc", "2027-01-15", "Confirmar monto con el contador", t));
  q.push(env.DB.prepare("INSERT OR IGNORE INTO deadlines (id, title, entity_id, due_on, notes, created_at) VALUES (?,?,?,?,?,?)").bind(uid(), "Renovación matrícula mercantil", "sas", "2027-03-31", "Cámara de Comercio de Bogotá", t));
  q.push(env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('seeded', ?)").bind(t));
  await env.DB.batch(q);
}

// ---------- suscripciones, conciliación bancaria y liquidaciones ----------
const pad2 = (x) => String(x).padStart(2, "0");
function addMonthsClamp(iso, k, day) {
  const [y, m] = iso.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1 + k, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  return `${t.getUTCFullYear()}-${pad2(t.getUTCMonth() + 1)}-${pad2(Math.min(day, last))}`;
}
// Fechas de cobro de una suscripción dentro de [from, to]
function subCharges(s, from, to) {
  if (s.cycle === "gratis" || !s.charge_date || !(s.amount > 0)) return [];
  const out = []; const day = Number(s.charge_date.slice(8, 10)); const step = s.cycle === "anual" ? 12 : 1;
  for (let k = 0; k < 600; k++) {
    const d = addMonthsClamp(s.charge_date, k * step, day);
    if (d > to || (s.ended_on && d > s.ended_on)) break;
    if (d >= from) out.push(d);
  }
  return out;
}
async function platNames(env) { return new Map((await env.DB.prepare("SELECT id, name FROM platforms").all()).results.map((b) => [b.id, b.name])); }
function subOut(s, names, today) {
  let ids = []; try { ids = JSON.parse(s.platform_ids || "[]"); } catch { /* vacío */ }
  const labels = ids.map((i) => names.get(i)).filter(Boolean);
  return { ...s, platform_ids: ids, platforms: labels, platforms_label: labels.length ? labels.join(", ") : "General de la empresa", pending: s.cycle !== "gratis" && (!s.charge_date || !(s.amount > 0)), next_charge: nextCharge(s, today), active: !s.ended_on || s.ended_on >= today };
}
const nextCharge = (s, today) => (s.ended_on && s.ended_on < today ? null : subCharges(s, today, "9999-12-31")[0] || null);
const shiftDate = (iso, days) => new Date(Date.parse(iso + "T00:00:00Z") + days * 864e5).toISOString().slice(0, 10);
const dayDiff = (a, b) => Math.abs(Date.parse(a + "T00:00:00Z") - Date.parse(b + "T00:00:00Z")) / 864e5;
const CARD_PAYMENT_RE = /(payment|pymt|pmt|autopay|thank you|pago)/i;
const words = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").split(/[^a-z0-9]+/).filter((w) => w.length >= 3);

// Empareja cada movimiento del banco con su soporte: factura, suscripción, pago de Amazon, movimiento registrado o declaración
async function reconcile(env, ent, from, to) {
  const lines = (await env.DB.prepare("SELECT bl.*, c.card_type FROM bank_lines bl LEFT JOIN cards c ON c.id = bl.card_id WHERE bl.entity_id = ? AND bl.posted_on BETWEEN ? AND ? ORDER BY bl.posted_on").bind(ent, from, to).all()).results;
  if (!lines.length) return;
  const wf = shiftDate(from, -40), wt = shiftDate(to, 15);
  const [invs, pays, moves, subs, taxes, used] = await Promise.all([
    env.DB.prepare("SELECT i.id, i.total, i.issue_date, i.card_id, COALESCE(s.name, i.supplier_name) AS supplier, i.invoice_number FROM invoices i JOIN businesses b ON b.id = i.business_id LEFT JOIN suppliers s ON s.id = i.supplier_id WHERE b.entity_id = ? AND i.kind != 'nota de crédito' AND i.total > 0 AND COALESCE(i.issue_date, substr(i.created_at,1,10)) BETWEEN ? AND ?").bind(ent, wf, wt).all(),
    env.DB.prepare("SELECT p.id, p.amount, p.paid_on, b.name AS business FROM payouts p JOIN businesses b ON b.id = p.business_id WHERE b.entity_id = ? AND p.paid_on BETWEEN ? AND ?").bind(ent, wf, wt).all(),
    env.DB.prepare("SELECT id, kind, amount, moved_on, concept, card_id FROM money_moves WHERE entity_id = ? AND moved_on BETWEEN ? AND ?").bind(ent, wf, wt).all(),
    env.DB.prepare("SELECT * FROM subscriptions WHERE entity_id = ?").bind(ent).all(),
    env.DB.prepare("SELECT tp.id, tp.amount, tp.filed_on, tp.due_date, tp.label, o.name AS obligation FROM tax_periods tp JOIN tax_obligations o ON o.id = tp.obligation_id WHERE o.entity_id = ? AND tp.amount > 0").bind(ent).all(),
    env.DB.prepare("SELECT id, match_kind, match_id FROM bank_lines WHERE entity_id = ? AND match_id IS NOT NULL").bind(ent).all(),
  ]);
  const taken = new Set(used.results.filter((u) => lines.every((l) => l.id !== u.id) || lines.find((l) => l.id === u.id).locked).map((u) => u.match_kind + ":" + u.match_id));
  const charges = subs.results.flatMap((s) => subCharges(s, wf, wt).map((d) => ({ id: s.id + "@" + d, date: d, s })));
  const near = (a, b) => Math.abs(a - b) <= 0.011;
  const ups = [];
  for (const l of lines) {
    if (l.locked) continue;
    const A = Math.abs(l.amount), out = l.amount < 0, free = (k, id) => !taken.has(k + ":" + id);
    let hit = null;
    const pick = (k, list, label) => { if (list.length) { const x = list[0]; hit = { kind: k, id: x.id, label: label(x) }; } };
    if (out) {
      pick("factura", invs.results.filter((i) => free("factura", i.id) && near(i.total, A) && i.issue_date && dayDiff(i.issue_date, l.posted_on) <= 12 && Date.parse(l.posted_on) >= Date.parse(i.issue_date) - 3 * 864e5)
        .sort((a, z) => (z.card_id === l.card_id) - (a.card_id === l.card_id) || dayDiff(a.issue_date, l.posted_on) - dayDiff(z.issue_date, l.posted_on)), (i) => `Factura ${[i.supplier, i.invoice_number].filter(Boolean).join(" ")}`);
      if (!hit) {
        const dw = words(l.description);
        pick("suscripcion", charges.filter((c) => free("suscripcion", c.id) && ((Math.abs(c.s.amount - A) <= Math.max(1, c.s.amount * 0.1) && dayDiff(c.date, l.posted_on) <= 5) || (words(c.s.name).some((w) => dw.some((x) => x.startsWith(w) || w.startsWith(x))) && dayDiff(c.date, l.posted_on) <= 8 && Math.abs(c.s.amount - A) <= c.s.amount * 0.35)))
          .sort((a, z) => dayDiff(a.date, l.posted_on) - dayDiff(z.date, l.posted_on)), (c) => `Suscripción ${c.s.name}`);
      }
      if (!hit) pick("movimiento", moves.results.filter((x) => free("movimiento", x.id) && x.kind !== "ingreso" && x.kind !== "aporte" && near(x.amount, A) && dayDiff(x.moved_on, l.posted_on) <= 6).sort((a, z) => (z.card_id === l.card_id) - (a.card_id === l.card_id)), (x) => x.concept);
      if (!hit) pick("impuesto", taxes.results.filter((t) => free("impuesto", t.id) && near(t.amount, A) && dayDiff(t.filed_on || t.due_date, l.posted_on) <= 20), (t) => `${t.obligation} ${t.label}`);
      if (!hit && l.card_type === "debito" && /(card|crd|credit|visa|mastercard|amex|discover|chase|capital one|citi|u\.?s\.? bank)/i.test(l.description) && CARD_PAYMENT_RE.test(l.description)) hit = { kind: "pago_tarjeta", id: null, label: "Pago a tarjeta de crédito (no es gasto)" };
    } else {
      if (l.card_type !== "debito" && l.card_id && CARD_PAYMENT_RE.test(l.description)) hit = { kind: "pago_tarjeta", id: null, label: "Pago de la tarjeta (no es ingreso)" };
      if (!hit) pick("pago_amazon", pays.results.filter((x) => free("pago_amazon", x.id) && near(x.amount, A) && dayDiff(x.paid_on, l.posted_on) <= 7), (x) => `Pago de ${x.business}`);
      if (!hit) pick("movimiento", moves.results.filter((x) => free("movimiento", x.id) && x.kind !== "gasto" && x.kind !== "retiro" && near(x.amount, A) && dayDiff(x.moved_on, l.posted_on) <= 6), (x) => x.concept);
    }
    if (hit && hit.id) taken.add(hit.kind + ":" + hit.id);
    const status = hit ? "conciliado" : "sin_soporte";
    if (status !== l.status || (hit?.kind || null) !== l.match_kind || (hit?.id || null) !== l.match_id || (hit?.label || null) !== l.match_label)
      ups.push(env.DB.prepare("UPDATE bank_lines SET status = ?, match_kind = ?, match_id = ?, match_label = ? WHERE id = ?").bind(status, hit?.kind || null, hit?.id || null, hit?.label || null, l.id));
  }
  for (let i = 0; i < ups.length; i += 80) await env.DB.batch(ups.slice(i, i + 80));
}
const BANK_PROMPT = `Eres un lector de extractos bancarios y estados de cuenta de tarjetas. Extrae SOLO los movimientos (transacciones) y responde SOLO con un objeto JSON válido, sin texto adicional:
{"period_end":"AAAA-MM-DD","lines":[{"date":"AAAA-MM-DD","description":"","amount":0,"direction":"sale|entra"}]}
"sale" = compra, cargo, retiro, comisión, cheque o pago hecho desde la cuenta. "entra" = depósito, abono, reembolso o pago recibido en la tarjeta. amount siempre positivo y sin símbolos.
No incluyas saldos, totales, resúmenes ni intereses calculados. Nunca escribas números completos de tarjetas o cuentas. Si un dato no aparece, omite esa línea.`;
async function readBank(env, { text, image }) {
  if (!env.AI && env.DEV === "1") return { period_end: "2026-09-30", lines: [{ date: "2026-09-05", description: "KEEPA.COM SUBSCRIPTION (PRUEBA)", amount: 21, direction: "sale" }, { date: "2026-09-12", description: "AMAZON PAYMENTS DEPOSIT (PRUEBA)", amount: 310.4, direction: "entra" }] };
  if (!env.AI) throw new Error("La lectura automática no está activada.");
  const model = env.AI_MODEL || "@cf/meta/llama-4-scout-17b-16e-instruct";
  const chunks = []; const t = String(text || "");
  for (let i = 0; i < t.length && chunks.length < 4; i += 9000) chunks.push(t.slice(i, i + 9000));
  if (!chunks.length) chunks.push("");
  const all = []; let period_end = null;
  for (const ch of chunks) {
    const content = [{ type: "text", text: BANK_PROMPT + (ch ? "\n\nTexto del extracto:\n" + ch : "") }];
    if (image && !ch) content.push({ type: "image_url", image_url: { url: image } });
    const out = await env.AI.run(model, { messages: [{ role: "user", content }], max_tokens: 3500, temperature: 0 });
    const x = parseModelJson(out?.response ?? out?.result?.response ?? out);
    if (x?.period_end) period_end = isoDate(x.period_end) || period_end;
    if (Array.isArray(x?.lines)) all.push(...x.lines);
  }
  return { period_end, lines: all };
}

// Herramientas sugeridas (una sola vez): quedan en Suscripciones con los datos de cobro por completar.
// Las que ya estaban como enlace en Herramientas también pasan a Suscripciones, sin duplicarse.
const SUGGESTED_TOOLS = [
  ["SellerAmp SAS", "https://selleramp.com", "Análisis de productos para arbitraje y wholesale. Incluye la extensión WAMP para Walmart (beta): si la usas allá, marca también Walmart en la misma ficha."],
  ["Keepa", "https://keepa.com", "Historial de precios, ventas y vendedores en Amazon."],
  ["Ecom Circles", "https://ecomcircles.com", "Sirve para Amazon y Walmart: repricer, inventario y pedidos en un solo panel. Marca Walmart en la misma ficha cuando la uses allá."],
  ["A2X", "https://www.a2xaccounting.com", "Pasa las liquidaciones de Amazon (y Walmart) a la contabilidad. Opcional por ahora."],
];
async function seedTools(env) {
  if (!(await env.DB.prepare("SELECT value FROM settings WHERE key = 'seed_zoho_v1'").first())) {
    const ex = await env.DB.prepare("SELECT id FROM subscriptions WHERE entity_id = 'llc' AND lower(name) LIKE '%zoho%'").first();
    const q = [env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('seed_zoho_v1', ?)").bind(now())];
    if (!ex) q.unshift(env.DB.prepare("INSERT INTO subscriptions (id, entity_id, business_id, platform_ids, name, url, amount, currency, cycle, charge_date, use_kind, notes, created_at) VALUES (?,'llc',NULL,'[]','Zoho Mail','https://mail.zoho.com/zm/#mail/folder/inbox',0,'USD','mensual','','empresa',?,?)").bind(uid(), "Bandeja de entrada del correo de Starkum. Si usas el plan gratis de Zoho, cambia el tipo a Gratis.", now()));
    await env.DB.batch(q);
  }
  if (await env.DB.prepare("SELECT value FROM settings WHERE key = 'seed_tools_v3'").first()) return;
  const plats = (await env.DB.prepare("SELECT p.id, p.name, p.business_id, b.entity_id FROM platforms p LEFT JOIN businesses b ON b.id = p.business_id").all()).results;
  const amazon = plats.find((x) => x.id === "amazon-us") || plats.find((x) => /amazon/i.test(x.name));
  const amazonEnt = amazon?.entity_id || "llc";
  const subs = (await env.DB.prepare("SELECT entity_id, name FROM subscriptions").all()).results;
  const norm = (n) => n.toLowerCase().replace(/\W/g, "");
  const has = (ent, name) => subs.some((x) => x.entity_id === ent && (norm(x.name).startsWith(norm(name)) || norm(name).startsWith(norm(x.name))));
  const FREE = /app amazon seller|amazon seller app|calculadora|calculator|chrome web store/i;
  const add = (ent, platIds, bizId, name, url, notes) => { subs.push({ entity_id: ent, name }); return env.DB.prepare("INSERT INTO subscriptions (id, entity_id, business_id, platform_ids, name, url, amount, currency, cycle, charge_date, use_kind, notes, created_at) VALUES (?,?,?,?,?,?,0,'USD',?,'','empresa',?,?)").bind(uid(), ent, bizId || null, JSON.stringify(platIds), name, url, FREE.test(name) ? "gratis" : "mensual", notes, now()); };
  const q = [];
  const links = (await env.DB.prepare("SELECT t.business_id, t.name, t.url, t.description, b.entity_id FROM tool_links t JOIN businesses b ON b.id = t.business_id WHERE b.entity_id IS NOT NULL AND b.entity_id != ''").all()).results;
  for (const l of links) if (!has(l.entity_id, l.name)) q.push(add(l.entity_id, plats.filter((x) => x.business_id === l.business_id).map((x) => x.id), l.business_id, l.name, l.url, l.description || null));
  if (amazon) for (const [n, u, d] of SUGGESTED_TOOLS) if (!has(amazonEnt, n)) q.push(add(amazonEnt, [amazon.id], amazon.business_id, n, u, d));
  q.push(env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('seed_tools_v3', ?)").bind(now()));
  await env.DB.batch(q);
}

// ---------- estados de cuenta: un archivo para la cuenta (Documentos › Bancarios) y para la tarjeta de débito ----------
const BANKS = [[/jp\s?morgan|chase/i, "Chase"], [/u\.?\s?s\.?\s?bank/i, "U.S. Bank"], [/discover/i, "Discover"], [/bank of america/i, "Bank of America"], [/wells fargo/i, "Wells Fargo"], [/capital one/i, "Capital One"], [/citi(bank)?\b/i, "Citi"], [/american express|amex/i, "American Express"], [/bancolombia/i, "Bancolombia"], [/davivienda/i, "Davivienda"], [/bbva/i, "BBVA"], [/nequi/i, "Nequi"], [/banco de bogot/i, "Banco de Bogotá"]];
const bankKey = (t) => { const s = String(t || ""); for (const [re, n] of BANKS) if (re.test(s)) return n; return s.trim(); };
const MON_IDX = { jan: 1, ene: 1, feb: 2, mar: 3, apr: 4, abr: 4, may: 5, jun: 6, jul: 7, aug: 8, ago: 8, sep: 9, oct: 10, nov: 11, dec: 12, dic: 12 };
function statementInfo(text, filename) {
  const t = String(text || ""); let end = null;
  const fm = String(filename || "").match(/(?:^|[^\d])(20\d{2})(\d{2})(\d{2})[-_ ]?statement/i);
  if (fm) end = `${fm[1]}-${fm[2]}-${fm[3]}`;
  const all = [...t.matchAll(/(?:through|thru|to|al|hasta)\s+([A-Za-zé]{3,10})\.?\s+(\d{1,2}),?\s+(\d{4})/gi)].map((m) => { const mo = MON_IDX[m[1].toLowerCase().slice(0, 3)]; return mo ? `${m[3]}-${pad2(mo)}-${pad2(m[2])}` : null; }).filter(Boolean);
  const nums = [...t.matchAll(/(?:through|thru|to|al|hasta)\s+(\d{1,2})\/(\d{1,2})\/(\d{2,4})/gi)].map((m) => `${m[3].length === 2 ? "20" + m[3] : m[3]}-${pad2(m[1])}-${pad2(m[2])}`);
  if (!end) end = [...all, ...nums].sort().pop() || null;
  const found = BANKS.find(([re]) => re.test(t) || re.test(filename || ""));
  return { bank: found ? found[1] : null, period_end: end };
}
async function fileRefs(env, fileId) {
  const r = await env.DB.prepare(`SELECT (SELECT COUNT(*) FROM company_docs WHERE file_id = ?1) + (SELECT COUNT(*) FROM card_cycles WHERE file_id = ?1) + (SELECT COUNT(*) FROM invoices WHERE file_id = ?1) + (SELECT COUNT(*) FROM money_moves WHERE file_id = ?1) + (SELECT COUNT(*) FROM settlements WHERE file_id = ?1) AS n`).bind(fileId).first();
  return r?.n || 0;
}
async function dropFileIfUnused(env, fileId) {
  if (!fileId || (await fileRefs(env, fileId)) > 0) return;
  const f = await env.DB.prepare("SELECT r2_key FROM files WHERE id = ?").bind(fileId).first();
  if (f) { await env.FILES.delete(f.r2_key); await env.DB.prepare("DELETE FROM files WHERE id = ?").bind(fileId).run(); }
}
// Liga el documento a la tarjeta en el ciclo cuyo corte está más cerca (±20 días); crea el ciclo si no existe.
async function linkStatement(env, docId, cardId, closing) {
  const doc = await env.DB.prepare("SELECT * FROM company_docs WHERE id = ?").bind(docId).first();
  const card = await env.DB.prepare("SELECT * FROM cards WHERE id = ?").bind(cardId).first();
  if (!doc || !doc.file_id || !card || !isoDate(closing)) return null;
  closing = isoDate(closing);
  await env.DB.prepare("UPDATE company_docs SET card_id = ?, issued_on = ? WHERE group_id = ?").bind(card.id, closing, doc.group_id).run();
  const cycles = (await env.DB.prepare("SELECT * FROM card_cycles WHERE card_id = ?").bind(card.id).all()).results.filter((c) => dayDiff(c.closing_date, closing) <= 20).sort((a, z) => dayDiff(a.closing_date, closing) - dayDiff(z.closing_date, closing));
  let cyc = cycles[0];
  if (!cyc) {
    const id = uid();
    await env.DB.prepare("INSERT OR IGNORE INTO card_cycles (id, card_id, closing_date, due_date, paid, created_at) VALUES (?,?,?,?,1,?)").bind(id, card.id, closing, closing, now()).run();
    cyc = await env.DB.prepare("SELECT * FROM card_cycles WHERE card_id = ? AND closing_date = ?").bind(card.id, closing).first();
  }
  const old = cyc.file_id;
  if (old !== doc.file_id) {
    await env.DB.prepare("UPDATE card_cycles SET file_id = ? WHERE id = ?").bind(doc.file_id, cyc.id).run();
    if (old) { await env.DB.prepare("UPDATE bank_lines SET file_id = ? WHERE file_id = ?").bind(doc.file_id, old).run(); await dropFileIfUnused(env, old); }
  }
  return { card: card.nickname, last4: card.last4, closing: cyc.closing_date };
}
// Al subir el extracto desde la tarjeta de débito, queda también en Documentos › Bancarios (mismo archivo).
async function statementDocFor(env, cycleId) {
  const c = await env.DB.prepare("SELECT cc.*, cd.entity_id, cd.issuer, cd.card_type, cd.nickname FROM card_cycles cc JOIN cards cd ON cd.id = cc.card_id WHERE cc.id = ?").bind(cycleId).first();
  if (!c || !c.file_id || c.card_type !== "debito") return;
  if (c.entity_id === "personal" || String(c.entity_id || "").startsWith("sp:")) return; // finanzas personales: no van a los documentos de la empresa
  if (await env.DB.prepare("SELECT id FROM company_docs WHERE file_id = ?").bind(c.file_id).first()) return;
  const ent = c.entity_id || "llc";
  const [y, mo] = c.closing_date.split("-");
  const meses = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
  await env.DB.prepare("INSERT INTO company_docs (id, group_id, entity_id, folder, title, issued_on, file_id, card_id, version, created_at) VALUES (?,?,?,'Bancarios',?,?,?,?,1,?)")
    .bind(uid(), uid(), ent, `Estado de cuenta ${bankKey(c.issuer) || c.nickname} · ${meses[Number(mo) - 1]} ${y}`, c.closing_date, c.file_id, c.card_id, now()).run();
}
// Sitio web de cada empresa y logo de Starkum Group (tomado de starkumgroup.com), una sola vez
const SAS_LOGO_URL = "https://horizons-cdn.hostinger.com/ace7513c-a775-491e-b986-8fbe3730a3d9/bae946874a2112a2b13a4fb10aadfcd2.png";
async function seedBrand(env) {
  if (await env.DB.prepare("SELECT value FROM settings WHERE key = 'brand_v1'").first()) return;
  for (const [id, web] of [["llc", "https://starkumholdings.com"], ["sas", "https://starkumgroup.com"]]) {
    const e = await env.DB.prepare("SELECT details FROM entities WHERE id = ?").bind(id).first();
    if (!e) continue;
    const d = JSON.parse(e.details || "{}");
    if (!d["Sitio web"]) { d["Sitio web"] = web; await env.DB.prepare("UPDATE entities SET details = ? WHERE id = ?").bind(JSON.stringify(d), id).run(); }
  }
  try {
    const r = await fetch(SAS_LOGO_URL);
    const type = r.headers.get("content-type") || "";
    if (r.ok && type.startsWith("image/")) await env.FILES.put("brand/entity-sas", await r.arrayBuffer(), { httpMetadata: { contentType: type } });
  } catch { /* sin conexión: queda el ícono por defecto */ }
  await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('brand_v1', ?)").bind(now()).run();
}
async function backfillStatements(env) {
  if (await env.DB.prepare("SELECT value FROM settings WHERE key = 'link_statements_v1'").first()) return;
  const cyc = (await env.DB.prepare("SELECT cc.id FROM card_cycles cc JOIN cards cd ON cd.id = cc.card_id WHERE cd.card_type = 'debito' AND cc.file_id IS NOT NULL").all()).results;
  for (const c of cyc) await statementDocFor(env, c.id);
  await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('link_statements_v1', ?)").bind(now()).run();
}

// ---------- espacio Personal: categorías, cuentas y conexión con SimpleFIN ----------
const PCATS = ["Ingresos", "Supermercado", "Restaurantes y comida", "Transporte y gasolina", "Vivienda", "Servicios (luz, agua, internet, celular)", "Salud y deporte", "Compras", "Entretenimiento", "Suscripciones", "Educación", "Viajes", "Familia y regalos", "Préstamos y créditos", "Movimientos del préstamo", "Efectivo (cajero)", "Trámites y legales", "Comisiones bancarias", "Impuestos", "Pago de tarjeta", "Transferencias", "Ahorro e inversión", "Empresa (Starkum)", "Otros"];
const NOT_SPENDING = ["Movimientos del préstamo", "Pago de tarjeta", "Transferencias", "Ahorro e inversión", "Empresa (Starkum)", "Ingresos"];
const SELF_RE = /jonth|caballero|withdrawal to|deposit from|transfer (to|from)|to (checking|savings)|from (checking|savings)|online banking transfer|internal transfer/i;
const PRULES = [
  ["Pago de tarjeta", /payment to chase card|chase credit crd|payment credit one|credit one bank.*payment|capital one.*(pymt|payment|mobile pmt)|discover.*(payment|pymt)|card payment|crd epay|payment[\s\-–:]*thank you|internet payment|mobile payment|autopay|automatic payment|card payment|crd pmt|credit card payment|pago tarjeta|epayment|e-payment|online payment.*card/i],
  ["Comisiones bancarias", /\bfee\b|interest charge|overdraft|maintenance|service charge|comisi[oó]n|cuota de manejo/i],
  ["Impuestos", /\birs\b|treas tax|tax pymt|dept of revenue|dian\b/i],
  ["Préstamos y créditos", /westlake|oportun|\bloan\b|lendingclub|upstart|affirm|klarna|afterpay|financ/i],
  ["Transferencias", /zelle|\bzel\b|venmo|cash app|paypal|transfer|xfer|wise\b|remitly|western union|nequi|daviplata/i],
  ["Efectivo (cajero)", /\batm\b|cash withdrawal|retiro cajero/i],
  ["Trámites y legales", /corporate filings|secretary of state|registered agent|notary|spantran|uscis|passport|dmv|cyberdrive/i],
  ["Suscripciones", /netflix|spotify|hulu|disney|hbo|max\.com|youtube|apple\.com\/bill|icloud|google \*|chatgpt|openai|anthropic|claude\.ai|adobe|canva|microsoft|prime video|paramount|peacock/i],
  ["Supermercado", /jewel|aldi|walmart|costco|target|whole foods|trader joe|mariano|kroger|meijer|sam'?s club|fresh market|\bd1\b|[ée]xito|carulla|olimpica|tiendas ara/i],
  ["Restaurantes y comida", /mcdonald|starbucks|dunkin|chipotle|subway|taco|pizza|burger|restaurant|cafe|coffee|doordash|uber \*?eats|grubhub|kfc|wendy|panera|chick-fil|popeyes|rappi/i],
  ["Transporte y gasolina", /ebike|lime\b|divvy|bird rides|shell|\bbp\b|exxon|mobil|chevron|speedway|marathon|citgo|\buber\b|lyft|ventra|metra|\bcta\b|parking|toll|ipass|terpel|gasolin/i],
  ["Vivienda", /\brent\b|apartment|mortgage|\bhoa\b|property mgmt|arriendo/i],
  ["Servicios (luz, agua, internet, celular)", /comed|nicor|peoples ?gas|wecenergy|village of|vzwrlss|water|t-mobile|verizon|at&t|xfinity|comcast|spectrum|electric|claro|movistar|tigo|\bepm\b|mint mobile/i],
  ["Salud y deporte", /cvs|walgreens|pharmacy|clinic|hospital|dental|medical|doctor|farmacia|eps\b|fitness|planet fit|\bgym\b/i],
  ["Viajes", /airline|american air|united air|delta air|southwest|spirit air|avianca|latam|hotel|airbnb|expedia|booking\.com|marriott|hilton/i],
  ["Educación", /universidad|tuition|udemy|coursera|unimagdalena|college/i],
  ["Entretenimiento", /cinema|\bamc\b|steam|playstation|xbox|nintendo|ticketmaster|concert/i],
  ["Compras", /amazon|amzn|ebay|best buy|home depot|lowe'?s|ikea|shein|temu|mercadolibre|etsy|macy|kohl|alibaba|aliexpress|apple\.com|apple com|wholesale|bulk depot|cosmetic|checkcard|purchase|\bpos\b|sq \*|\bsp /i],
];
const merchantKey = (d) => String(d || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[0-9#*.,\/\\-]+/g, " ").replace(/\b(pos|purchase|debit|card|visa|recurring|online|www|com|inc|llc)\b/g, " ").replace(/\s+/g, " ").trim().split(" ").slice(0, 3).join(" ");
function autoCategory(desc, amount, rules, cardType) {
  const key = merchantKey(desc);
  const r = rules.find((x) => key && (key === x.pattern || key.startsWith(x.pattern) || x.pattern.startsWith(key)));
  if (r) return r.category;
  if (SELF_RE.test(desc)) return "Transferencias";
  // En una tarjeta de crédito, lo que entra es un pago a la tarjeta, una devolución o una recompensa; nunca un ingreso
  // En la cuenta del préstamo (carro, etc.) los pagos ya salieron como gasto desde tu cuenta de banco: no se cuentan dos veces
  if (cardType === "prestamo") return "Movimientos del préstamo";
  if (cardType === "credito" && amount > 0) return /refund|return|reembolso|devoluci/i.test(desc) ? "Compras" : /reward|cash ?back|statement credit|bonus/i.test(desc) ? "Ingresos" : "Pago de tarjeta";
  const card = PRULES.find((x) => x[0] === "Pago de tarjeta")[1], tr = PRULES.find((x) => x[0] === "Transferencias")[1];
  if (amount > 0) { if (card.test(desc)) return "Pago de tarjeta"; if (/refund|reembolso|return/i.test(desc)) return "Compras"; if (tr.test(desc)) return "Transferencias"; return "Ingresos"; }
  for (const [c, re] of PRULES) if (re.test(desc)) return c;
  return "Otros";
}
// Personas dueñas del dinero en el espacio personal ("personal" = Jonth; "starkum" = pasado a la empresa)
const DEFAULT_PEOPLE = [{ id: "dayana", name: "Dayana" }, { id: "bryan", name: "Bryan" }];
async function getPeople(env) {
  const v = (await env.DB.prepare("SELECT value FROM settings WHERE key = 'p_people'").first())?.value;
  return v ? JSON.parse(v) : DEFAULT_PEOPLE;
}
// Las personas que aparecen en "De quién" dentro de un perfil: todas menos el dueño del perfil (Jonth aparece por su nombre)
async function peopleFor(env, sid) {
  const sp = await getSpace(env, sid); const self = sp?.person || "personal";
  const base = await getPeople(env);
  for (const x of await listSpaces(env)) if (!base.some((b) => b.id === x.person)) base.push({ id: x.person, name: x.name.replace(/^Finanzas\s+/i, "") });
  const owner = await env.DB.prepare("SELECT name FROM users WHERE email = ?").bind(ownerEmail(env)).first();
  const list = self === "personal" ? base : [{ id: "personal", name: owner?.name && !/^administrador/i.test(owner.name) ? owner.name.split(" ")[0] : "Jonth" }, ...base];
  return list.filter((x) => x.id !== self);
}
async function allPeopleIds(env) { return ["personal", ...(await getPeople(env)).map((x) => x.id), ...(await listSpaces(env)).map((x) => x.person)]; }
// Una sola vez: la Chase (dinero de Dayana) y la Bank of America (dinero de Bryan)
async function seedOwners(env) {
  if (await env.DB.prepare("SELECT value FROM settings WHERE key = 'owners_v1'").first()) return;
  await env.DB.batch([
    env.DB.prepare("UPDATE cards SET money_owner = 'dayana' WHERE others_money = 1 AND money_owner IS NULL AND (issuer LIKE '%Chase%' OR nickname LIKE '%Chase%' OR nickname LIKE '%TOTAL CHECKING%')"),
    env.DB.prepare("UPDATE cards SET money_owner = 'bryan' WHERE others_money = 1 AND money_owner IS NULL AND (issuer LIKE '%America%' OR nickname LIKE '%Bank of America%' OR nickname LIKE '%Adv Plus%')"),
    env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('owners_v1', ?)").bind(now()),
  ]);
}
async function categorizePersonal(env) {
  await seedOwners(env); await seedSpaces(env);
  if (!(await env.DB.prepare("SELECT value FROM settings WHERE key = 'pcat_v3'").first())) {
    await env.DB.prepare("UPDATE bank_lines SET category = NULL WHERE entity_id = 'personal' AND cat_manual = 0 AND COALESCE(status, '') != 'empresa'").run();
    await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('pcat_v3', ?)").bind(now()).run();
  }
  const rows = (await env.DB.prepare("SELECT bl.id, bl.description, bl.amount, c.card_type FROM bank_lines bl LEFT JOIN cards c ON c.id = bl.card_id WHERE (bl.entity_id = 'personal' OR bl.entity_id LIKE 'sp:%') AND bl.category IS NULL LIMIT 3000").all()).results;
  if (!rows.length) return;
  const rules = (await env.DB.prepare("SELECT pattern, category FROM p_rules").all()).results;
  const ups = rows.map((r) => env.DB.prepare("UPDATE bank_lines SET category = ? WHERE id = ?").bind(autoCategory(r.description, r.amount, rules, r.card_type), r.id));
  for (let i = 0; i < ups.length; i += 80) await env.DB.batch(ups.slice(i, i + 80));
}
// Cifrado de la URL de acceso de SimpleFIN con la clave secreta VAULT_KEY del Worker (nunca en texto plano)
async function vaultKey(env) {
  if (!env.VAULT_KEY || String(env.VAULT_KEY).length < 16) return null;
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(env.VAULT_KEY)));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
const ub64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function sealSecret(env, text) {
  const key = await vaultKey(env); if (!key) throw new Error("Falta la clave VAULT_KEY en Cloudflare.");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(text)));
  return JSON.stringify({ iv: b64(iv), ct: b64(ct) });
}
async function openSecret(env, sealed) {
  const key = await vaultKey(env); if (!key || !sealed) return null;
  const { iv, ct } = JSON.parse(sealed);
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: ub64(iv) }, key, ub64(ct)));
}
const sfinHostOk = (u) => { try { const x = new URL(u); return x.protocol === "https:" && (x.hostname === "simplefin.org" || x.hostname.endsWith(".simplefin.org")); } catch { return false; } };
function sfinMock(start) {
  const d = (n) => Math.floor(Date.now() / 1000) - n * 86400;
  const tx = (id, n, amt, desc) => ({ id, posted: d(n), amount: String(amt), description: desc });
  return { errors: [], accounts: [
    { id: "ACT-chk-1", name: "Chase Total Checking (PRUEBA)", currency: "USD", balance: "1840.25", "balance-date": d(0), org: { name: "Chase", domain: "chase.com" }, transactions: start ? [tx("t1", 2, -64.18, "JEWEL OSCO #3402 LA GRANGE"), tx("t2", 4, -12.5, "STARBUCKS STORE 2231"), tx("t3", 6, 2500, "PAYROLL DEPOSIT"), tx("t4", 8, -38.4, "SHELL OIL 57444"), tx("t5", 9, -15.49, "NETFLIX.COM")] : [] },
    { id: "ACT-cc-1", name: "Discover It Card (PRUEBA)", currency: "USD", balance: "-523.12", "balance-date": d(0), org: { name: "Discover", domain: "discover.com" }, transactions: start ? [tx("t6", 3, -89.99, "AMAZON.COM*2K4T1 AMZN.COM/BILL"), tx("t7", 5, -42.1, "CHIPOTLE 1123"), tx("t8", 10, 300, "INTERNET PAYMENT - THANK YOU")] : [] },
  ] };
}
// Cada perfil de finanzas puede tener su propia conexión de SimpleFIN ("personal" usa las claves de siempre)
const sfKey = (sid, k) => (!sid || sid === "personal" ? k : `${k}:${sid}`);
async function sfinGet(env, path, sid = "personal") {
  const sealed = (await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(sfKey(sid, "sfin_access")).first())?.value;
  if (!sealed) throw new Error("Todavía no conectas SimpleFIN.");
  const access = await openSecret(env, sealed);
  if (!access) throw new Error("No se pudo abrir la conexión: revisa la clave VAULT_KEY en Cloudflare.");
  if (access === "mock" && env.DEV === "1") return sfinMock(/start-date/.test(path));
  const u = new URL(access);
  const auth = "Basic " + btoa(decodeURIComponent(u.username) + ":" + decodeURIComponent(u.password));
  u.username = ""; u.password = "";
  const r = await fetch(u.toString().replace(/\/$/, "") + path, { headers: { authorization: auth } });
  if (r.status === 403) throw new Error("SimpleFIN rechazó el acceso: vuelve a conectar con un nuevo código.");
  if (!r.ok) throw new Error("SimpleFIN no respondió (" + r.status + ").");
  return r.json();
}
// Trae el historial por tramos de 45 días (SimpleFIN limita el rango de cada consulta)
async function sfinSync(env, days = 30, fromDate = null, sid = "personal") {
  const startMs = fromDate ? Date.parse(fromDate + "T00:00:00Z") : Date.now() - days * 864e5;
  const windows = [];
  for (let a = startMs; a < Date.now(); a += 45 * 864e5) windows.push([Math.floor(a / 1000), Math.floor(Math.min(Date.now() + 864e5, a + 45 * 864e5) / 1000)]);
  let added = 0; const errors = []; const touched = new Map();
  for (let w = 0; w < windows.length; w++) {
    const [s0, e0] = windows[w];
    const data = await sfinGet(env, `/accounts?start-date=${s0}&end-date=${e0}&pending=1`, sid);
    errors.push(...(data.errors || []));
    const r = await sfinStore(env, data, w === windows.length - 1, touched);
    added += r;
  }
  await categorizePersonal(env);
  for (const [ent, r] of touched) if (["llc", "sas"].includes(ent)) await reconcile(env, ent, r.from, r.to);
  const status = { last_sync: now(), added, from: new Date(startMs).toISOString().slice(0, 10), errors: [...new Set(errors)].slice(0, 5) };
  await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind(sfKey(sid, "sfin_status"), JSON.stringify(status)).run();
  return status;
}
async function sfinStore(env, data, updateBalances, touched) {
  const cards = (await env.DB.prepare("SELECT id, entity_id, owner, sfin_id, card_type, credit_limit, balance_manual FROM cards WHERE sfin_id IS NOT NULL").all()).results;
  let added = 0;
  for (const a of data.accounts || []) {
    const card = cards.find((c) => c.sfin_id === a.id); if (!card) continue;
    // balance_at = la fecha en que el banco reportó el saldo (no la de la sincronización)
    // Algunos bancos (p. ej. Credit One) mandan como "saldo" de la tarjeta el crédito disponible con signo negativo.
    // Si el saldo es exactamente el disponible y conocemos el límite, la deuda real es límite − disponible.
    let bal = num(a.balance); const avail = num(a["available-balance"]);
    if (card.card_type === "credito" && Number(card.credit_limit) > 0 && bal != null && avail != null && avail > 0 && Math.abs(bal + avail) < 0.005) bal = -Math.max(0, Math.round((Number(card.credit_limit) - avail) * 100) / 100);
    // Saldo corregido a mano (el banco manda datos que no cuadran): la conexión trae movimientos pero no lo sobrescribe
    if (updateBalances && !card.balance_manual) await env.DB.prepare("UPDATE cards SET balance = ?, available = ?, balance_at = ?, bank_balance_at = ?, currency = ? WHERE id = ?").bind(bal, avail, a["balance-date"] ? new Date(a["balance-date"] * 1000).toISOString() : now(), a["balance-date"] ? new Date(a["balance-date"] * 1000).toISOString() : null, a.currency || "USD", card.id).run();
    // Las tarjetas personales registradas en una empresa (para sus facturas) llevan sus movimientos al espacio Personal
    const ent = String(card.entity_id || "").startsWith("sp:") ? card.entity_id : card.entity_id === "personal" || card.owner === "personal" || !card.entity_id ? "personal" : card.entity_id;
    const ids = (a.transactions || []).map((t) => `sfin:${a.id}:${t.id}`);
    const have = new Set();
    for (let i = 0; i < ids.length; i += 90) { const part = ids.slice(i, i + 90); (await env.DB.prepare(`SELECT ext_id FROM bank_lines WHERE ext_id IN (${part.map(() => "?").join(",")})`).bind(...part).all()).results.forEach((r) => have.add(r.ext_id)); }
    const ins = [];
    for (const t of a.transactions || []) {
      const ext = `sfin:${a.id}:${t.id}`;
      const ts = Number(t.posted) || Number(t.transacted_at) || 0; const day = ts ? new Date(ts * 1000).toISOString().slice(0, 10) : now().slice(0, 10);
      const amount = Math.round((num(t.amount) || 0) * 100) / 100; if (!amount) continue;
      const desc = String(t.description || t.payee || t.memo || "Movimiento").replace(/\d{9,}/g, (x) => "•••• " + x.slice(-4)).slice(0, 200);
      if (have.has(ext)) { ins.push(env.DB.prepare("UPDATE bank_lines SET posted_on = ?, amount = ?, pending = ? WHERE ext_id = ?").bind(day, amount, Number(t.posted) ? 0 : 1, ext)); continue; }
      // Puede existir ya el mismo movimiento leído de un extracto, o traído antes por otra conexión del banco
      // (cuando la cuenta se vuelve a vincular cambia su identificador): se une a él en vez de duplicarlo
      {
        const same = await env.DB.prepare("SELECT id FROM bank_lines WHERE card_id = ? AND (ext_id IS NULL OR (ext_id LIKE 'sfin:%' AND ext_id NOT LIKE ?)) AND ABS(amount - ?) < 0.005 AND posted_on BETWEEN ? AND ? ORDER BY ABS(julianday(posted_on) - julianday(?)), ext_id IS NULL LIMIT 1").bind(card.id, `sfin:${a.id}:%`, amount, shiftDate(day, -4), shiftDate(day, 4), day).first();
        if (same) { ins.push(env.DB.prepare("UPDATE bank_lines SET ext_id = ?, pending = ? WHERE id = ?").bind(ext, Number(t.posted) ? 0 : 1, same.id)); have.add(ext); continue; }
      }
      ins.push(env.DB.prepare("INSERT INTO bank_lines (id, entity_id, card_id, posted_on, description, amount, ext_id, pending, created_at) VALUES (?,?,?,?,?,?,?,?,?)").bind(uid(), ent, card.id, day, desc, amount, ext, Number(t.posted) ? 0 : 1, now()));
      added++;
      const r = touched.get(ent) || { from: day, to: day }; if (day < r.from) r.from = day; if (day > r.to) r.to = day; touched.set(ent, r);
    }
    for (let i = 0; i < ins.length; i += 80) await env.DB.batch(ins.slice(i, i + 80));
  }
  // Algunos bancos (Credit One) mandan a una tarjeta movimientos que son de otra: los que repiten exactamente los de la tarjeta indicada se ignoran
  for (const c of (await env.DB.prepare("SELECT id, feed_dupe_of FROM cards WHERE feed_dupe_of IS NOT NULL AND feed_dupe_of != ''").all()).results)
    await env.DB.prepare("UPDATE bank_lines SET status = 'ignorado' WHERE card_id = ? AND status != 'ignorado' AND ext_id LIKE 'sfin:%' AND EXISTS (SELECT 1 FROM bank_lines v WHERE v.card_id = ? AND v.posted_on = bank_lines.posted_on AND ABS(v.amount - bank_lines.amount) < 0.005 AND v.description = bank_lines.description)").bind(c.id, c.feed_dupe_of).run();
  return added;
}

// ---------- roles ----------
// admin: todo · standard: ver, subir facturas y documentos, revisar lo que sube, enviar a correos autorizados · viewer: ver y descargar
const ROLES = ["admin", "standard", "viewer"];
const normRole = (r) => (r === "member" ? "standard" : ROLES.includes(r) ? r : "standard");
// Qué puede ver cada usuario: las empresas (con su rol) y los perfiles de finanzas que se le autoricen.
// Sin dato = acceso a empresas como antes. Los perfiles de finanzas solo los ve el dueño (ADMIN_EMAIL) o a quien él autorice.
// levels: { <perfil>: "admin" | "viewer" } — qué puede hacer en cada perfil de finanzas ("personal" = Mis finanzas)
function parseAccess(v) {
  try {
    const a = v ? JSON.parse(v) : {};
    const levels = {};
    if (a.levels && typeof a.levels === "object") for (const [k, l] of Object.entries(a.levels)) { if (l === "admin" || l === "viewer") levels[String(k)] = l; }
    else if (Array.isArray(a.spaces)) for (const k of a.spaces) levels[String(k)] = "admin";
    return { companies: a.companies !== false, spaces: Object.keys(levels), levels };
  } catch { return { companies: true, spaces: [], levels: {} }; }
}
const ownerEmail = (env) => String(env.ADMIN_EMAIL || "contact@starkumholdings.com").toLowerCase();
const spaceEnt = (sid) => (sid === "personal" ? "personal" : "sp:" + sid);
// Cuentas de un perfil: el de Jonth ("personal") por su regla de siempre; los demás, las que se le asignaron
async function spaceCards(env, sid) {
  // Mis finanzas: las cuentas personales y, para verlas en un solo lugar, también las de las empresas (su dinero es de Starkum)
  if (sid === "personal") return (await env.DB.prepare("SELECT * FROM cards WHERE active = 1 AND (entity_id = 'personal' OR (owner = 'personal' AND COALESCE(entity_id, '') NOT LIKE 'sp:%') OR (owner = 'empresa' AND entity_id IN ('llc', 'sas'))) ORDER BY others_money, card_type DESC, nickname").all()).results
    .map((c) => (c.owner === "empresa" && ["llc", "sas"].includes(c.entity_id) ? { ...c, company: true } : c));
  // Las propias del perfil (entity_id sp:…) y las compartidas desde otro perfil (space_cards); "oculta" es por perfil
  const rows = (await env.DB.prepare("SELECT c.*, sc.hidden AS sp_hidden, sc.space_id AS shared_in FROM cards c LEFT JOIN space_cards sc ON sc.card_id = c.id AND sc.space_id = ? WHERE c.active = 1 AND (c.entity_id = ? OR sc.space_id IS NOT NULL) ORDER BY c.card_type DESC, c.nickname").bind(sid, "sp:" + sid).all()).results;
  return rows.map(({ sp_hidden, shared_in, ...c }) => ({ ...c, hide_summary: shared_in ? sp_hidden : c.hide_summary, shared: !!shared_in && c.entity_id !== "sp:" + sid }));
}
async function listSpaces(env) { return (await env.DB.prepare("SELECT * FROM spaces ORDER BY created_at").all()).results; }
// Tasa oficial del BCV (bolívares por dólar), guardada unas horas para no consultarla a cada rato
async function vesRate(env) {
  const raw = (await env.DB.prepare("SELECT value FROM settings WHERE key = 'fx_ves'").first())?.value;
  const cur = raw ? JSON.parse(raw) : null;
  if (cur && Date.now() - Date.parse(cur.checked) < 6 * 3600e3) return cur;
  try {
    const r = await fetch("https://ve.dolarapi.com/v1/dolares/oficial", { headers: { accept: "application/json" } });
    const j = await r.json(); const rate = Number(j.promedio || j.venta || j.compra);
    if (!(rate > 0)) throw new Error("sin tasa");
    const v = { rate, date: j.fechaActualizacion || now(), source: "BCV (oficial)", checked: now() };
    await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('fx_ves', ?)").bind(JSON.stringify(v)).run();
    return v;
  } catch { return cur || (env.DEV === "1" ? { rate: 200, date: now(), source: "Prueba local", checked: now() } : null); }
}
// Una sola vez: el perfil "Finanzas Dayana" con la cuenta Chase (2033) y la Chase Freedom (0828) compartidas con el de Jonth
async function seedSpaces(env) {
  if (await env.DB.prepare("SELECT value FROM settings WHERE key = 'spaces_v1'").first()) return;
  const q = [env.DB.prepare("INSERT OR IGNORE INTO spaces (id, name, person, created_at) VALUES ('dayana', 'Finanzas Dayana', 'dayana', ?)").bind(now())];
  const cards = (await env.DB.prepare("SELECT id, nickname, issuer, last4 FROM cards WHERE active = 1 AND (entity_id = 'personal' OR (owner = 'personal' AND COALESCE(entity_id, '') NOT LIKE 'sp:%'))").all()).results
    .filter((c) => /chase/i.test((c.issuer || "") + " " + c.nickname) && ["2033", "0828"].includes(String(c.last4)));
  for (const c of cards) q.push(env.DB.prepare("INSERT OR IGNORE INTO space_cards (space_id, card_id, hidden) VALUES ('dayana', ?, 0)").bind(c.id));
  q.push(env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('spaces_v1', ?)").bind(now()));
  await env.DB.batch(q);
}
async function getSpace(env, sid) {
  if (sid === "personal") return { id: "personal", name: "Mis finanzas", person: "personal" };
  return await env.DB.prepare("SELECT * FROM spaces WHERE id = ?").bind(sid).first();
}
const STANDARD_WRITES = [
  ["POST", /^\/invoices$/], ["POST", /^\/invoices\/[\w-]+\/extract$/], ["PUT", /^\/invoices\/[\w-]+$/],
  ["POST", /^\/docs$/], ["POST", /^\/docs\/[\w-]+\/extract$/], ["POST", /^\/tax\/periods\/[\w-]+\/file$/], ["POST", /^\/records$/], ["POST", /^\/send$/], ["POST", /^\/scan\/logs$/], ["POST", /^\/lots$/], ["POST", /^\/moves$/],
  ["POST", /^\/bank\/read$/], ["POST", /^\/bank\/lines$/], ["POST", /^\/bank\/statement$/], ["POST", /^\/settlements$/],
];
function permissionError(role, method, path) {
  if (method === "GET" || path === "/auth/logout" || role === "admin") return null;
  if (role === "viewer") return "Tu acceso es de solo consulta: puedes ver y descargar, pero no subir ni cambiar nada.";
  if (STANDARD_WRITES.some(([mm, re]) => mm === method && re.test(path))) return null;
  return "Solo el administrador puede editar o eliminar registros. Tu rol permite subir facturas y documentos.";
}

// ---------- sesión ----------
async function currentUser(req, env) {
  const token = cookie(req, "sid");
  if (!token) return null;
  const h = await sha256(token);
  const row = await env.DB.prepare("SELECT s.email, s.expires_at, u.name, u.role, u.access FROM sessions s JOIN users u ON u.email = s.email WHERE s.token_hash = ? AND u.active = 1").bind(h).first();
  if (!row || row.expires_at < Date.now()) return null;
  return { email: row.email, name: row.name, role: normRole(row.role), access: parseAccess(row.access) };
}
function sessionCookie(token, maxAge) {
  return `sid=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

// ---------- correo ----------
async function sendMail(env, msg) {
  const from = env.MAIL_FROM || "intranet@velknoxiq.com";
  if (env.DEV === "1" || !env.EMAIL) {
    await env.DB.prepare("INSERT INTO dev_outbox (id, to_email, subject, raw, created_at) VALUES (?,?,?,?,?)").bind(uid(), msg.to, msg.subject, msg.devNote || "", now()).run();
    console.log(`[correo de prueba] para ${msg.to}: ${msg.subject} ${msg.devNote || ""}`);
    return;
  }
  await env.EMAIL.send({
    to: msg.to, from, subject: msg.subject, text: msg.text, html: msg.html,
    attachments: (msg.attachments || []).map((a) => ({ content: a.bytes, filename: a.filename, type: a.mime || "application/octet-stream", disposition: "attachment" })),
  });
}

// ---------- archivos ----------
async function storeFile(env, user, file, originalSize) {
  if (!file || typeof file.arrayBuffer !== "function") throw new Error("Falta el archivo.");
  if (file.size > MAX_UPLOAD) throw new Error("El archivo supera 50 MB.");
  const id = uid();
  const key = `files/${id}`;
  const mime = file.type || "application/octet-stream";
  await env.FILES.put(key, await file.arrayBuffer(), { httpMetadata: { contentType: mime } });
  await env.DB.prepare("INSERT INTO files (id, r2_key, filename, mime, size, original_size, uploaded_by, uploaded_at) VALUES (?,?,?,?,?,?,?,?)")
    .bind(id, key, file.name || "archivo", mime, file.size, num(originalSize) || file.size, user.email, now()).run();
  return id;
}
async function serveFile(env, id, download) {
  const f = await env.DB.prepare("SELECT * FROM files WHERE id = ?").bind(id).first();
  if (!f) return fail("Archivo no encontrado.", 404);
  const obj = await env.FILES.get(f.r2_key);
  if (!obj) return fail("Archivo no encontrado en el almacenamiento.", 404);
  const name = encodeURIComponent(f.filename);
  return new Response(obj.body, { headers: {
    "content-type": f.mime, "cache-control": "private, max-age=300",
    "content-disposition": `${download ? "attachment" : "inline"}; filename*=UTF-8''${name}`,
    "x-content-type-options": "nosniff",
  } });
}

// ---------- lectura de facturas con IA ----------
const EXTRACT_PROMPT = `Eres un lector de facturas y recibos. Extrae los datos del documento y responde SOLO con un objeto JSON válido, sin texto adicional, con esta forma exacta:
{"supplier":{"name":"","address":"","phone":"","email":"","website":"","tax_id":""},"buyer":{"name":"","address":""},"invoice_number":"","po_number":"","issue_date":"AAAA-MM-DD","due_date":"AAAA-MM-DD","currency":"USD","subtotal":0,"tax":0,"shipping":0,"discount":0,"total":0,"payment_method":"","payment_card_last4":"","payment_status":"pagada|pendiente|desconocido","items":[{"description":"","sku":"","upc":"","qty":0,"unit_cost":0,"line_total":0}],"confidence":{"invoice_number":0.0,"issue_date":0.0,"total":0.0,"supplier":0.0,"items":0.0}}
"payment_card_last4" son SOLO los últimos 4 dígitos de la tarjeta con que se pagó si el recibo los muestra (por ejemplo "XXXX1002" o "Visa ending in 1002" → "1002"); nunca escribas el número completo.
Reglas: usa "" o null cuando un dato no aparezca; nunca inventes datos; fechas en formato AAAA-MM-DD; montos como números sin símbolos; confidence entre 0 y 1 según qué tan legible estaba cada dato.`;

function parseModelJson(text) {
  if (!text) return null;
  if (typeof text === "object") return text;
  const start = text.indexOf("{"); const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch { return null; }
}
async function extractWorkersAI(env, { image, text }) {
  if (!env.AI && env.DEV === "1") return { supplier: { name: "Midwest Wholesale Supply (PRUEBA)", address: "100 Demo St, Chicago, IL", phone: "(312) 555-0100", email: "ventas@midwest-demo.com", website: "midwest-demo.com", tax_id: "" }, buyer: { name: "Starkum Holdings LLC", address: "La Grange, IL" }, invoice_number: "INV-1042", po_number: "PO-221", issue_date: "2026-10-20", due_date: "2026-11-19", currency: "USD", subtotal: 480, tax: 12.5, shipping: 25, discount: 0, total: 517.5, payment_method: "VISA XXXX1002", payment_card_last4: "1002", payment_status: "pendiente", items: [{ description: "Producto de prueba A", upc: "012345678905", qty: 24, unit_cost: 15 }, { description: "Producto de prueba B", upc: "", qty: 12, unit_cost: 10 }], confidence: { invoice_number: 0.95, issue_date: 0.9, total: 0.92, supplier: 0.85, items: 0.6 } };
  if (!env.AI) throw new Error("La lectura automática no está activada.");
  const model = env.AI_MODEL || "@cf/meta/llama-4-scout-17b-16e-instruct";
  const content = [{ type: "text", text: EXTRACT_PROMPT + (text ? "\n\nTexto del documento:\n" + text.slice(0, 12000) : "") }];
  if (image) content.push({ type: "image_url", image_url: { url: image } });
  const out = await env.AI.run(model, { messages: [{ role: "user", content }], max_tokens: 1500, temperature: 0 });
  return parseModelJson(out?.response ?? out?.result?.response ?? out);
}
async function claudeSpend(env, add = 0) {
  const month = new Date().toISOString().slice(0, 7);
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'claude_spend'").first();
  let s = row ? JSON.parse(row.value) : { month, usd: 0 };
  if (s.month !== month) s = { month, usd: 0 };
  if (add) { s.usd += add; await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('claude_spend', ?)").bind(JSON.stringify(s)).run(); }
  return s;
}
async function extractClaude(env, { image, text }) {
  if (!env.ANTHROPIC_API_KEY) throw new Error("La relectura con Claude no está configurada.");
  const cap = Number(env.CLAUDE_MONTHLY_CAP_USD || 2);
  const spend = await claudeSpend(env);
  if (spend.usd >= cap) throw new Error(`Se alcanzó el tope mensual de relecturas con Claude ($${cap}).`);
  const content = [];
  if (image) {
    const m = image.match(/^data:(image\/[a-z]+);base64,(.+)$/);
    if (m) content.push({ type: "image", source: { type: "base64", media_type: m[1], data: m[2] } });
  }
  content.push({ type: "text", text: EXTRACT_PROMPT + (text ? "\n\nTexto del documento:\n" + text.slice(0, 20000) : "") });
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: env.CLAUDE_MODEL || "claude-haiku-5-5", max_tokens: 1500, messages: [{ role: "user", content }] }),
  });
  if (!res.ok) throw new Error("Claude no pudo leer la factura (" + res.status + ").");
  const data = await res.json();
  const rateIn = Number(env.CLAUDE_RATE_IN || 1), rateOut = Number(env.CLAUDE_RATE_OUT || 5);
  const cost = ((data.usage?.input_tokens || 0) * rateIn + (data.usage?.output_tokens || 0) * rateOut) / 1e6;
  await claudeSpend(env, cost);
  return parseModelJson(data.content?.map((c) => c.text || "").join(""));
}
function last4Of(field, method) {
  const d = String(field || "").replace(/\D/g, "");
  if (d.length >= 4) return d.slice(-4);
  const m = String(method || "").match(/(?:ending(?: in)?|terminad[ao] en|x{2,}|\*{2,}|•{2,}|#)\s*(\d{4})\b/i);
  return m ? m[1] : "";
}
function cleanExtraction(x) {
  if (!x || typeof x !== "object") return null;
  const s = x.supplier || {}, b = x.buyer || {};
  return {
    supplier_name: s.name || "", supplier_address: s.address || "", supplier_tax_id: s.tax_id || "",
    supplier_email: s.email || "", supplier_phone: s.phone || "", supplier_website: s.website || "",
    buyer_name: b.name || "", buyer_address: b.address || "",
    invoice_number: x.invoice_number || "", po_number: x.po_number || "",
    issue_date: isoDate(x.issue_date), due_date: isoDate(x.due_date), currency: (x.currency || "USD").toUpperCase().slice(0, 3),
    subtotal: num(x.subtotal), tax: num(x.tax), shipping: num(x.shipping), discount: num(x.discount), total: num(x.total),
    payment_method: String(x.payment_method || "").replace(/\d{8,}/g, (d) => "•••• " + d.slice(-4)), payment_last4: last4Of(x.payment_card_last4, x.payment_method), payment_status: ["pagada", "pendiente"].includes(x.payment_status) ? x.payment_status : "pendiente",
    items: Array.isArray(x.items) ? x.items.slice(0, 200).map((i) => ({ description: i.description || "", sku: i.sku || "", upc: i.upc || "", qty: num(i.qty), unit_cost: num(i.unit_cost), line_total: num(i.line_total) })) : [],
    confidence: x.confidence && typeof x.confidence === "object" ? x.confidence : {},
  };
}
async function invoiceChecks(env, inv) {
  const checks = [];
  if (inv.invoice_number) {
    const dup = await env.DB.prepare("SELECT id FROM invoices WHERE invoice_number = ? AND COALESCE(supplier_id,'') = COALESCE(?, '') AND id != ? LIMIT 1")
      .bind(inv.invoice_number, inv.supplier_id || null, inv.id || "").first();
    checks.push(dup ? { level: "mal", text: `Posible duplicada: ya existe la factura ${inv.invoice_number} de este proveedor.`, link: dup.id } : { level: "bien", text: `No es duplicada: no hay otra ${inv.invoice_number} de este proveedor.` });
  } else checks.push({ level: "atencion", text: "Falta el número de factura." });
  if (inv.kind === "suscripción") { checks.push({ level: "bien", text: "Factura de suscripción: es soporte del gasto para el contador. No aplica lo que pide Amazon para facturas de compra." }); return checks; }
  if (num(inv.tax) > 0) checks.push({ level: "atencion", text: `Te cobraron impuesto de venta (${Number(inv.tax).toFixed(2)}). Con tu certificado de reventa podrías reclamarlo.` });
  if (inv.kind === "recibo") checks.push({ level: "atencion", text: "Amazon no acepta recibos de tienda como prueba de compra: guárdalo para tus cuentas, pero para Amazon necesitas una factura del proveedor." });
  const missing = [];
  if (!inv.supplier_name) missing.push("nombre del proveedor");
  if (!inv.supplier_address) missing.push("dirección del proveedor");
  if (!inv.supplier_phone) missing.push("teléfono del proveedor");
  if (!inv.supplier_website) missing.push("sitio web del proveedor");
  if (!inv.buyer_name) missing.push("nombre del comprador");
  if (!inv.buyer_address) missing.push("dirección del comprador");
  if (!inv.issue_date) missing.push("fecha");
  const items = typeof inv.items === "string" ? JSON.parse(inv.items || "[]") : inv.items || [];
  if (!items.some((i) => num(i.qty) > 0)) missing.push("cantidades por producto");
  if (items.length && !items.some((i) => i.upc || i.sku)) missing.push("identificador de producto (UPC, modelo o ASIN)");
  if (inv.issue_date && Date.now() - Date.parse(inv.issue_date) > 365 * 864e5) missing.push("fecha reciente (tiene más de un año)");
  checks.push(missing.length ? { level: "atencion", text: "Para presentarla a Amazon le falta: " + missing.join(", ") + "." } : { level: "bien", text: "Tiene lo básico que pide Amazon: proveedor, comprador, fecha de menos de un año, productos identificados y cantidades. Verifica que tu nombre y dirección coincidan con Seller Central." });
  return checks;
}

// ---------- proveedores: detectar o crear ----------
const normName = (n) => String(n || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .replace(/\(prueba\)/g, "").replace(/[^a-z0-9 ]+/g, " ")
  .replace(/\b(inc|llc|l l c|ltd|co|corp|corporation|company|sas|s a s|sa|de cv|limited|the)\b/g, " ").replace(/\s+/g, " ").trim();
async function findOrCreateSupplier(env, inv, x) {
  const name = (x && x.supplier_name) || inv.supplier_name;
  if (!name || !normName(name)) return null;
  const biz = await env.DB.prepare("SELECT entity_id FROM businesses WHERE id = ?").bind(inv.business_id).first();
  const pool = (await env.DB.prepare("SELECT s.id, s.name FROM suppliers s JOIN businesses sb ON sb.id = s.business_id WHERE s.business_id = ?1 OR (sb.entity_id IS NOT NULL AND sb.entity_id = ?2)").bind(inv.business_id, biz?.entity_id || "__none__").all()).results;
  const target = normName(name);
  const hit = pool.find((p) => normName(p.name) === target) || pool.find((p) => { const n = normName(p.name); return n.length >= 4 && target.length >= 4 && (n.includes(target) || target.includes(n)); });
  const v = (k) => (x && x[k]) || inv[k] || null;
  const isTool = inv.kind === "suscripción";
  if (hit) {
    if (isTool) await env.DB.prepare("UPDATE suppliers SET kind = 'Herramientas/Suscripciones', status = COALESCE(NULLIF(status,'investigar'), 'activo') WHERE id = ? AND COALESCE(kind, 'Otro') = 'Otro'").bind(hit.id).run();
    await env.DB.prepare("UPDATE suppliers SET email = COALESCE(NULLIF(email,''), ?), phone = COALESCE(NULLIF(phone,''), ?), website = COALESCE(NULLIF(website,''), ?), address = COALESCE(NULLIF(address,''), ?), tax_id = COALESCE(NULLIF(tax_id,''), ?) WHERE id = ?")
      .bind(v("supplier_email"), v("supplier_phone"), v("supplier_website"), v("supplier_address"), v("supplier_tax_id"), hit.id).run();
    return { id: hit.id, name: hit.name, created: false };
  }
  const id = uid();
  await env.DB.prepare("INSERT INTO suppliers (id, business_id, name, kind, status, email, phone, website, address, tax_id, platforms, notes, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .bind(id, inv.business_id, String(name).trim(), isTool ? "Herramientas/Suscripciones" : "Otro", isTool ? "activo" : null, v("supplier_email"), v("supplier_phone"), v("supplier_website"), v("supplier_address"), v("supplier_tax_id"), inv.platforms || "[]", "Creado automáticamente desde una factura.", now()).run();
  return { id, name: String(name).trim(), created: true };
}
async function backfillSuppliers(env) {
  const done = await env.DB.prepare("SELECT value FROM settings WHERE key = 'backfill_suppliers_v1'").first();
  if (done) return;
  const rows = (await env.DB.prepare("SELECT * FROM invoices WHERE supplier_id IS NULL AND COALESCE(supplier_name,'') != ''").all()).results;
  for (const inv of rows) {
    const s = await findOrCreateSupplier(env, inv, null);
    if (s) await env.DB.prepare("UPDATE invoices SET supplier_id = ? WHERE id = ?").bind(s.id, inv.id).run();
  }
  await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('backfill_suppliers_v1', ?)").bind(now()).run();
}

// ---------- lectura de documentos de la empresa ----------
function titleFromFilename(name) {
  let t = String(name || "").replace(/\.[a-z0-9]{2,5}$/i, "").replace(/[_]+/g, " ").replace(/\s+/g, " ").trim();
  if (/^(img|image|scan|scanned|doc|document|dsc|photo|foto|whatsapp image)[\s\-]*\d/i.test(t) || /^[\w-]{20,}$/.test(t) && !/\s/.test(t)) return "";
  return t.slice(0, 80);
}
const DOC_PROMPT = `Eres un lector de documentos legales y fiscales de empresas (EE. UU. y Colombia). Lee el documento y responde SOLO con un objeto JSON válido, sin texto adicional, con esta forma:
{"doc_type":"ein|articles|tax_return|operating_agreement|good_standing|annual_report|sales_tax_registration|resale_certificate|tax_notice|rut|camara_comercio|bank|license|contract|other","suggested_title":"","suggested_folder":"Legales|Fiscales|Bancarios|Licencias y permisos|Contratos|Impuestos por año","issued_on":"AAAA-MM-DD","expires_on":"AAAA-MM-DD","company":{"legal_name":"","ein":"","nit":"","state":"","address":"","state_account_id":"","formation_date":"","registered_agent":""},"tax_obligation":null,"tax_return":null}
Si el documento establece una obligación periódica de declarar impuestos (por ejemplo, impuesto de ventas de Illinois Form ST-1 trimestral), llena "tax_obligation" así: {"name":"","agency":"","account_id":"","frequency":"mensual|bimestral|trimestral|cuatrimestral|anual","effective_date":"AAAA-MM-DD","due_day":20,"due_offset_months":1}. due_day es el día del mes de vencimiento y due_offset_months cuántos meses después del fin del período vence.
"suggested_title" es un nombre corto y claro en español para archivar el documento (máximo 60 caracteres), por ejemplo "Carta de asignación del EIN", "Operating Agreement", "Certificado de existencia Cámara de Comercio", "Notificación IDOR – declaración ST-1". Sin la palabra "documento" ni fechas largas.
Si el documento ES una declaración de impuestos ya llenada o presentada, o un comprobante de pago de impuestos (por ejemplo Form ST-1 "Sales and Use Tax and E911 Surcharge Return", IVA formulario 300, retención 350), usa doc_type "tax_return" y llena "tax_return" así: {"form":"ST-1","tax_name":"Impuesto de ventas Illinois (ST-1)","agency":"","account_id":"","period_start":"AAAA-MM-DD","period_end":"AAAA-MM-DD","filed_on":"AAAA-MM-DD","confirmation":"","amount":0,"is_payment":false}. amount es el total a pagar de la declaración (0 si no hay impuesto). En ese caso deja "tax_obligation" en null.
Reglas: usa "" o null cuando un dato no aparezca; nunca inventes datos; copia números (EIN, NIT, cuenta) exactamente como aparecen; fechas en AAAA-MM-DD.`;
async function runDocModel(env, { image, text }) {
  if (!env.AI && env.DEV === "1" && /Sales and Use Tax/i.test(text || "")) return { doc_type: "tax_return", suggested_title: "Declaración ST-1 3.er trimestre 2026", suggested_folder: "Fiscales", issued_on: "2026-10-21", company: {}, tax_obligation: null, tax_return: { form: "ST-1", tax_name: "Impuesto de ventas Illinois (ST-1)", agency: "Illinois Department of Revenue", account_id: "4648-4965", period_start: "", period_end: "", filed_on: "2026-10-21", confirmation: "", amount: 0 } };
  if (!env.AI && env.DEV === "1") return { doc_type: "sales_tax_registration", suggested_title: "Notificación de declaración electrónica (ST-1)", suggested_folder: "Fiscales", issued_on: "2026-08-26", expires_on: null, company: { legal_name: "STARKUM HOLDINGS LLC", ein: "", state: "Illinois", address: "121 W HILLGROVE AVE UNIT 2, LA GRANGE IL 60525-1000", state_account_id: "4648-4965" }, tax_obligation: { name: "Impuesto de ventas Illinois (ST-1)", agency: "Illinois Department of Revenue", account_id: "4648-4965", frequency: "trimestral", effective_date: "2026-08-26", due_day: 20, due_offset_months: 1 } };
  if (!env.AI) throw new Error("La lectura automática no está activada.");
  const model = env.AI_MODEL || "@cf/meta/llama-4-scout-17b-16e-instruct";
  const content = [{ type: "text", text: DOC_PROMPT + (text ? "\n\nTexto del documento:\n" + text.slice(0, 12000) : "") }];
  if (image) content.push({ type: "image_url", image_url: { url: image } });
  const out = await env.AI.run(model, { messages: [{ role: "user", content }], max_tokens: 1200, temperature: 0 });
  return parseModelJson(out?.response ?? out?.result?.response ?? out);
}
const FREQS = { mensual: 1, bimestral: 2, trimestral: 3, cuatrimestral: 4, anual: 12 };
const MES = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
function ymd(y, m, d) { const t = new Date(Date.UTC(y, m, d)); return t.toISOString().slice(0, 10); }
function shiftWeekend(iso) { const t = new Date(iso + "T00:00:00Z"); const wd = t.getUTCDay(); if (wd === 6) t.setUTCDate(t.getUTCDate() + 2); if (wd === 0) t.setUTCDate(t.getUTCDate() + 1); return t.toISOString().slice(0, 10); }
async function generatePeriods(env, ob) {
  const step = FREQS[ob.frequency] || 3;
  const st = new Date(ob.start_date + "T00:00:00Z");
  let y = st.getUTCFullYear(), m = Math.floor(st.getUTCMonth() / step) * step;
  const horizon = new Date(Date.now() + 120 * 864e5);
  const stmts = [];
  for (let i = 0; i < 200; i++) {
    const start = ymd(y, m, 1);
    if (new Date(start + "T00:00:00Z") > horizon) break;
    const endMonth = m + step - 1;
    const end = ymd(y, endMonth + 1, 0);
    const due = shiftWeekend(ymd(y, endMonth + Number(ob.due_offset ?? 1), Math.min(Number(ob.due_day) || 20, 28)));
    const label = step === 12 ? `${y}` : step === 3 ? `${y} · ${Math.floor(m / 3) + 1}.º trimestre (${MES[m]}–${MES[endMonth % 12]})` : step === 1 ? `${y} · ${MES[m]}` : `${y} · ${MES[m]}–${MES[endMonth % 12]}`;
    stmts.push(env.DB.prepare("INSERT OR IGNORE INTO tax_periods (id, obligation_id, label, period_start, period_end, due_date, status, created_at) VALUES (?,?,?,?,?,?,'pendiente',?)").bind(uid(), ob.id, label, start, end, due, now()));
    m += step; if (m >= 12) { y += Math.floor(m / 12); m %= 12; }
  }
  if (stmts.length) await env.DB.batch(stmts);
}
async function createObligation(env, entityId, t, sourceDocId) {
  const start = isoDate(t.effective_date || t.start_date);
  if (!t.name || !start) return null;
  const ex = await findObligation(env, entityId, t);
  if (ex) return { id: ex.id, created: false, name: ex.name };
  const id = uid();
  const ob = { id, entity_id: entityId, name: String(t.name).slice(0, 120), agency: t.agency || "", account_id: t.account_id || "", frequency: FREQS[t.frequency] ? t.frequency : "trimestral", due_day: Number(t.due_day) || 20, due_offset: Number(t.due_offset_months ?? t.due_offset ?? 1), start_date: start };
  await env.DB.prepare("INSERT INTO tax_obligations (id, entity_id, name, agency, account_id, frequency, due_day, due_offset, start_date, source_doc_id, notes, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
    .bind(id, entityId, ob.name, ob.agency, ob.account_id, ob.frequency, ob.due_day, ob.due_offset, ob.start_date, sourceDocId || null, t.notes || null, now()).run();
  await generatePeriods(env, ob);
  return { id, created: true, name: ob.name };
}
async function findObligation(env, entityId, t) {
  const acct = String(t.account_id || "").replace(/\D/g, "");
  const all = (await env.DB.prepare("SELECT * FROM tax_obligations WHERE entity_id = ?").bind(entityId).all()).results;
  if (acct) { const hit = all.find((o) => String(o.account_id || "").replace(/\D/g, "") === acct); if (hit) return hit; }
  const nm = normName(t.name || t.tax_name || "");
  const form = String(t.form || "").toLowerCase();
  return all.find((o) => (nm && normName(o.name) === nm) || (form && o.name.toLowerCase().includes(form))) || null;
}
// Lee una declaración presentada y la registra en su período (crea la obligación si no existe).
function returnFromText(text) {
  const t = String(text || "");
  if (!/Sales and Use Tax/i.test(t) || !/ST-1/i.test(t)) return null;
  const m = t.match(/(\d{2})\/(\d{2})\/(\d{4})\s*-\s*(\d{2})\/(\d{2})\/(\d{4})/);
  if (!m) return null;
  const conf = t.match(/\b\d-\d{3}-\d{3}-\d{3}\b/);
  const acct = t.match(/\b\d{4}-\d{4}\b/);
  return { form: "ST-1", tax_name: "Impuesto de ventas Illinois (ST-1)", agency: "Illinois Department of Revenue", account_id: acct ? acct[0] : "", period_start: `${m[3]}-${m[1]}-${m[2]}`, period_end: `${m[6]}-${m[4]}-${m[5]}`, confirmation: conf ? conf[0] : "" };
}
async function registerReturn(env, entityId, r, doc) {
  const pend = isoDate(r.period_end); if (!pend) return null;
  const pstart = isoDate(r.period_start) || pend;
  let ob = await findObligation(env, entityId, r);
  let created = false;
  if (!ob) {
    const months = Math.max(1, Math.round((new Date(pend) - new Date(pstart)) / (30.4 * 864e5)));
    const endM = Number(pend.slice(5, 7));
    const frequency = months >= 10 ? "anual" : months <= 1 && endM % 3 !== 0 ? "mensual" : endM % 3 === 0 ? "trimestral" : months <= 2 ? "bimestral" : "cuatrimestral";
    const name = r.tax_name || (r.form ? "Declaración " + r.form : "Declaración de impuestos");
    const c = await createObligation(env, entityId, { name, agency: r.agency || "", account_id: r.account_id || "", frequency, effective_date: pstart, due_day: 20, due_offset_months: 1 }, doc.id);
    if (!c) return null;
    ob = await env.DB.prepare("SELECT * FROM tax_obligations WHERE id = ?").bind(c.id).first(); created = true;
  } else {
    if (pstart < ob.start_date) await env.DB.prepare("UPDATE tax_obligations SET start_date = ? WHERE id = ?").bind(pstart, ob.id).run(), (ob.start_date = pstart);
    await generatePeriods(env, ob);
  }
  const per = await env.DB.prepare("SELECT * FROM tax_periods WHERE obligation_id = ? AND period_start <= ? AND period_end >= ?").bind(ob.id, pend, pend).first();
  if (!per) return { obligation: ob.name, created, label: null };
  const amount = r.amount === "" || r.amount == null || isNaN(Number(r.amount)) ? per.amount : Number(r.amount);
  const status = r.is_payment ? "pagada" : per.status === "pagada" ? "pagada" : "presentada";
  const note = r.confirmation ? `Confirmación ${r.confirmation}` : null;
  await env.DB.prepare(`UPDATE tax_periods SET status = ?, amount = ?, filed_on = COALESCE(?, filed_on), ${r.is_payment ? "payment_file_id" : "return_file_id"} = ?, notes = CASE WHEN ? IS NULL THEN notes WHEN notes IS NULL OR notes = '' THEN ? WHEN instr(notes, ?) > 0 THEN notes ELSE notes || ' · ' || ? END WHERE id = ?`)
    .bind(status, amount, isoDate(r.filed_on), doc.file_id, note, note, note, note, per.id).run();
  return { obligation: ob.name, created, label: per.label, status };
}
function periodState(p) {
  if (p.status !== "pendiente") return p.status;
  return p.due_date < new Date().toISOString().slice(0, 10) ? "vencida" : "pendiente";
}

// ---------- Cerebro Amazon: proveedores con estado y hoja de escaneo ----------
const SUP_STATUS = ["investigar", "listo", "contactado", "activo", "no_enviar", "descartado"];
const SCAN_LISTS = ["prioritario", "enero", "vigilancia", "no_comprar"];

function slug(s) { return normName(s).replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60); }
// Regla rápida del Cerebro para productos sin ficha (FINANZAS §30.2): etiqueta ≤ factor × Buy Box
function quickRule(bb, weight) {
  if (!bb || bb < 35) return null;
  let f = bb < 60 ? 0.33 : bb <= 100 ? 0.38 : null;
  if (f == null) return null;
  if (weight && weight > 2.3) f -= 0.04 * Math.ceil(weight - 2.3);
  return Math.round(bb * f * 100) / 100;
}
function scanVerdict(item, r) {
  const reasons = [];
  if (item?.list === "no_comprar") reasons.push("Está en la lista de no comprar");
  if (r.can_sell === "no") reasons.push("La cuenta no puede venderlo");
  if (r.can_sell === "solicitud") reasons.push("Pide aprobación para vender");
  if (r.amazon_sells === "si") reasons.push("Amazon vende este ASIN");
  if (r.buybox && !/^tercero/.test(r.buybox)) reasons.push(r.buybox === "amazon" ? "La Buy Box es de Amazon" : r.buybox === "marca" ? "La Buy Box es de la marca" : "No hay Buy Box");
  if (r.drops === "si") reasons.push("Caídas fuertes de precio en 90 días");
  if (r.hazmat === "si") reasons.push("Pide revisión de producto peligroso");
  if (r.size_ok === "no") reasons.push("No es tamaño estándar");
  let limit = null;
  if (item && item.ceiling != null) {
    const need = (String(item.ceiling_note || "").match(/Buy Box ≥\s*(\d+(?:[.,]\d+)?)/) || [])[1];
    const appOk = /^tercero/.test(r.buybox || "") && item.ceiling_app != null && (!/FBA/.test(item.ceiling_note || "") || r.buybox === "tercero_fba") && (!need || (r.buybox_price != null && r.buybox_price >= Number(need.replace(",", "."))));
    limit = appOk ? item.ceiling_app : item.ceiling;
  }
  else limit = quickRule(r.buybox_price, r.weight);
  if (r.shelf_price != null && limit != null && r.shelf_price > limit) reasons.push(`El precio de etiqueta supera el máximo (${limit.toFixed(2)})`);
  const missing = [];
  if (!r.can_sell) missing.push("si puedes venderlo"); if (!r.buybox) missing.push("quién tiene la Buy Box"); if (r.shelf_price == null) missing.push("precio de etiqueta");
  if (limit == null && !reasons.length) missing.push(item ? "techo de compra (pídelo al Cerebro)" : "precio de la Buy Box (35–100) para la regla rápida");
  const verdict = reasons.length ? "no" : missing.length ? "incompleto" : "cumple";
  return { verdict, reasons: reasons.length ? reasons : missing.map((x) => "Falta: " + x), limit };
}
async function importCerebro(env, b, biz) {
  const stamp = b.source_updated ? new Date(Number(b.source_updated) * 1000).toISOString() : now();
  const existing = (await env.DB.prepare("SELECT * FROM suppliers").all()).results;
  const byName = new Map(existing.map((s) => [normName(s.name), s]));
  const stmts = []; let created = 0, updated = 0;
  for (const s of b.suppliers || []) {
    if (!s.name) continue;
    const key = normName(s.name);
    const ex = byName.get(key) || existing.find((e) => normName(e.name).split(" (")[0] === key.split(" (")[0]);
    const status = SUP_STATUS.includes(s.status) ? s.status : "investigar";
    const f = [s.kind || null, s.location || null, s.min_order || null, s.amazon_policy || null, s.amazon_note || null, s.risk || null, s.risk_note || null, s.priority || null, s.decision || null, s.director_note || null, s.draft_text || null, s.draft_condition || null, s.draft_channel || null, s.contact_order || null, stamp];
    if (ex) {
      stmts.push(env.DB.prepare(`UPDATE suppliers SET kind = COALESCE(NULLIF(kind,''), ?), location = ?, min_order = ?, amazon_policy = ?, amazon_note = ?, risk = ?, risk_note = ?, priority = ?, decision = ?, director_note = ?, draft_text = ?, draft_condition = ?, draft_channel = ?, contact_order = ?, source_updated = ?,
        website = COALESCE(NULLIF(website,''), ?), phone = COALESCE(NULLIF(phone,''), ?), email = COALESCE(NULLIF(email,''), ?),
        status = CASE WHEN status_by = 'manual' THEN status ELSE ? END, source = COALESCE(source, 'cerebro') WHERE id = ?`).bind(...f, s.website || null, s.phone || null, s.email || null, status, ex.id));
      updated++;
    } else {
      stmts.push(env.DB.prepare(`INSERT INTO suppliers (id, business_id, name, kind, location, min_order, amazon_policy, amazon_note, risk, risk_note, priority, decision, director_note, draft_text, draft_condition, draft_channel, contact_order, source_updated, website, phone, email, status, status_by, source, brand_auth, platforms, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'cerebro','cerebro','pendiente','["Amazon US"]',?)`).bind(uid(), biz, s.name, ...f, s.website || null, s.phone || null, s.email || null, status, now()));
      created++;
    }
  }
  const ids = [];
  (b.scan_items || []).forEach((it, i) => {
    if (!it.name) return;
    const id = "cb-" + slug(it.name); ids.push(id);
    stmts.push(env.DB.prepare(`INSERT INTO scan_items (id, business_id, name, code, stores, ceiling, ceiling_app, ceiling_note, max_units, risk, list, purpose, ficha, source, sort, active, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'cerebro',?,1,?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, code = excluded.code, stores = excluded.stores, ceiling = excluded.ceiling, ceiling_app = excluded.ceiling_app, ceiling_note = excluded.ceiling_note, max_units = excluded.max_units, risk = excluded.risk, list = excluded.list, purpose = excluded.purpose, ficha = excluded.ficha, sort = excluded.sort, active = 1, updated_at = excluded.updated_at WHERE scan_items.source = 'cerebro'`)
      .bind(id, biz, it.name, it.code || null, it.stores || null, num(it.ceiling), num(it.ceiling_app), it.ceiling_note || null, num(it.max_units), it.risk || null, SCAN_LISTS.includes(it.list) ? it.list : "prioritario", it.purpose || null, it.ficha || null, i, stamp));
  });
  if (b.scan_items) stmts.push(env.DB.prepare(`UPDATE scan_items SET active = 0 WHERE business_id = ? AND source = 'cerebro' AND id NOT IN (${ids.map(() => "?").join(",") || "''"})`).bind(biz, ...ids));
  if (b.scan_guide) stmts.push(env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind("scan_guide_" + biz, JSON.stringify({ guide: b.scan_guide, updated: stamp })));
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  return { created, updated, items: ids.length };
}

// ---------- aprobaciones de marca: qué tan lista está cada factura ----------
function approvalCheck(inv, a, legal, addr) {
  const items = JSON.parse(inv.items || "[]");
  const units = items.reduce((t, i) => t + (Number(i.qty) || 0), 0);
  const days = inv.issue_date ? Math.floor((Date.now() - Date.parse(inv.issue_date)) / 864e5) : null;
  const norm = (x) => normName(x).replace(/\s+/g, "");
  const fails = [];
  if (inv.kind === "recibo") fails.push("es un recibo de tienda (Amazon pide factura de mayorista o fabricante)");
  if (days == null) fails.push("no tiene fecha");
  else if (days > 180) fails.push(`tiene ${days} días (Amazon suele pedir menos de 180)`);
  if (units < (a.min_units || 10)) fails.push(`suma ${units} unidades (pides ${a.min_units || 10} o más)`);
  if (!inv.supplier_name && !inv.supplier) fails.push("falta el nombre del proveedor");
  if (!inv.supplier_address) fails.push("falta la dirección del proveedor");
  if (!inv.supplier_phone && !inv.supplier_website && !inv.supplier_email) fails.push("falta un contacto del proveedor (teléfono, web o correo)");
  if (!inv.buyer_name) fails.push("falta tu nombre como comprador");
  else if (legal && !norm(inv.buyer_name).includes(norm(legal).slice(0, 12))) fails.push(`el comprador dice "${inv.buyer_name}" y debe coincidir con "${legal}"`);
  if (!inv.buyer_address) fails.push("falta tu dirección como comprador");
  else if (addr && !norm(inv.buyer_address).includes(norm(addr.split(",")[0]).slice(0, 10))) fails.push("la dirección del comprador no coincide con la de la empresa");
  const brand = norm(a.brand);
  if (brand && !items.some((i) => norm(i.description).includes(brand)) && !norm(inv.supplier_name || inv.supplier || "").includes(brand)) fails.push(`no veo la marca "${a.brand}" en los productos`);
  return { id: inv.id, supplier: inv.supplier || inv.supplier_name, invoice_number: inv.invoice_number, issue_date: inv.issue_date, units, ok: !fails.length, fails };
}

// ---------- tarjetas y lotes ----------
const NETWORKS = ["Visa", "Mastercard", "American Express", "Discover", "Otra"];
const LOT_STAGES = ["comprado", "etiquetado", "enviado", "recibido", "vendiendo", "recuperado"];
function cardLabel(c) { return `${c.network || "Tarjeta"} ${c.card_type === "debito" ? "débito" : "crédito"} terminada en ${c.last4}${c.issuer ? " (" + c.issuer + ")" : ""}${c.holder ? ", titular " + c.holder : ""}`; }
function clampDay(y, m, d) { return ymd(y, m, Math.min(d, new Date(Date.UTC(y, m + 1, 0)).getUTCDate())); }
// Crea los ciclos (cierre → pago) del mes anterior, el actual y el siguiente de cada tarjeta
async function ensureCycles(env) {
  const cards = (await env.DB.prepare("SELECT id, card_type, closing_day, due_day, created_at FROM cards WHERE active = 1 AND ((closing_day IS NOT NULL AND due_day IS NOT NULL) OR card_type = 'debito')").all()).results;
  if (!cards.length) return;
  const t = new Date(); const stmts = [];
  for (const c of cards) for (const k of [-3, -2, -1, 0, 1]) {
    const y = t.getUTCFullYear(), m = t.getUTCMonth() + k;
    const debit = c.card_type === "debito";
    const close = clampDay(y, m, debit ? c.closing_day || 31 : c.closing_day);
    const due = debit ? close : c.due_day > c.closing_day ? clampDay(y, m, c.due_day) : clampDay(y, m + 1, c.due_day);
    // Los ciclos anteriores al registro de la tarjeta se dan por pagados (sirven solo para subir extractos viejos)
    const before = due < c.created_at.slice(0, 10) ? 1 : 0;
    stmts.push(env.DB.prepare("INSERT OR IGNORE INTO card_cycles (id, card_id, closing_date, due_date, paid, created_at) VALUES (?,?,?,?,?,?)").bind(uid(), c.id, close, due, before, now()));
  }
  if (stmts.length) await env.DB.batch(stmts);
}
const CARD_PROMPT = `Lee la foto del frente de una tarjeta de crédito o débito y responde SOLO con JSON válido: {"issuer":"","network":"Visa|Mastercard|American Express|Discover|Otra","card_type":"credito|debito","holder":"","last4":"","exp_month":0,"exp_year":0}.
"card_type" es "debito" si la tarjeta dice DEBIT o DÉBITO; si no, "credito".
"issuer" es el banco o emisor (por ejemplo Chase, Capital One, Discover). "holder" es el nombre impreso. "last4" son SOLO los últimos 4 dígitos del número. Nunca escribas el número completo ni el código de seguridad. exp_year con 4 dígitos. Usa "" o 0 si no se ve.`;
async function readCard(env, image) {
  if (!env.AI && env.DEV === "1") return { card_type: "credito", issuer: "Chase", network: "Visa", holder: "JONTH CABALLERO", last4: "1002", exp_month: 8, exp_year: 2029 };
  if (!env.AI) throw new Error("La lectura automática no está activada.");
  const out = await env.AI.run(env.AI_MODEL || "@cf/meta/llama-4-scout-17b-16e-instruct", { messages: [{ role: "user", content: [{ type: "text", text: CARD_PROMPT }, { type: "image_url", image_url: { url: image } }] }], max_tokens: 300, temperature: 0 });
  const x = parseModelJson(out?.response ?? out?.result?.response ?? out) || {};
  const safe = (v) => String(v || "").replace(/\d[\d\s-]{7,}\d/g, "").trim().slice(0, 60);
  const net = NETWORKS.find((n) => n.toLowerCase() === String(x.network || "").toLowerCase()) || (/amex|american/i.test(x.network) ? "American Express" : /master/i.test(x.network) ? "Mastercard" : /visa/i.test(x.network) ? "Visa" : /discover/i.test(x.network) ? "Discover" : "");
  const em = Number(x.exp_month) || 0, ey = Number(x.exp_year) || 0;
  return { card_type: /deb/i.test(x.card_type || "") ? "debito" : "credito", issuer: safe(x.issuer), network: net, holder: safe(x.holder), last4: (String(x.last4 || "").replace(/\D/g, "").match(/(\d{4})$/) || [])[1] || "", exp_month: em >= 1 && em <= 12 ? em : null, exp_year: ey > 2000 && ey < 2100 ? ey : ey > 20 && ey < 100 ? 2000 + ey : null };
}

// ---------- estado de documentos ----------
function docStatus(expires) {
  if (!expires) return { key: "vigente", label: "Vigente" };
  const days = Math.floor((Date.parse(expires) - Date.now()) / 864e5);
  if (days < 0) return { key: "vencido", label: "Vencido" };
  if (days <= 60) return { key: "por_vencer", label: "Por vencer", days };
  return { key: "vigente", label: "Vigente", days };
}

// ---------- API ----------
async function api(req, env, url, user) {
  const p = url.pathname.replace(/^\/api/, "");
  const m = req.method;
  const body = async () => { try { return await req.json(); } catch { return {}; } };
  const isOwner = user.email === ownerEmail(env);
  const acc = user.access || { companies: true, spaces: [] };
  const spaceOnly = !isOwner && !acc.companies;
  const isAdmin = user.role === "admin" && !spaceOnly;
  const canSpace = (sid) => !!sid && (isOwner || acc.spaces.includes(sid));
  // En cada perfil: "admin" cambia todo, "viewer" solo mira
  const canWriteSpace = (sid) => !!sid && (isOwner || (acc.levels || {})[sid] === "admin");
  const writing = m !== "GET";
  const entSpace = (e) => (e === "personal" ? "personal" : String(e || "").startsWith("sp:") ? String(e).slice(3) : null);
  // Empresas: según el acceso a empresas. Perfiles de finanzas: el dueño o quien tenga ese perfil autorizado.
  const entOk = (e) => (["llc", "sas"].includes(e) && !spaceOnly) || (entSpace(e) ? (writing ? canWriteSpace : canSpace)(entSpace(e)) : false);
  const qEnt = url.searchParams.get("entity");
  if (qEnt && entSpace(qEnt) && !canSpace(entSpace(qEnt))) return fail("No encontrado.", 404);
  const qSpace = url.searchParams.get("space");
  if (qSpace && !canSpace(qSpace)) return fail("No encontrado.", 404);
  // Quien solo tiene perfiles de finanzas no ve nada de las empresas
  if (spaceOnly) {
    const allowed = p === "/me" || p === "/auth/logout" || p === "/entities" || p === "/businesses" || p === "/platforms" || p.startsWith("/personal/") || (p === "/spaces" && m === "GET") || p === "/fx/ves"
      || (p === "/bank/read" && m === "POST") || (p === "/bank/lines" && m === "POST") || (p === "/bank/statement" && m === "POST")
      || (p === "/cards" && (m === "GET" || m === "POST")) || (/^\/cards\/[\w-]+$/.test(p) && m === "PUT") || (/^\/cards\/cycles\/[\w-]+\/file$/.test(p) && m === "POST")
      || (p === "/moves" && m === "POST") || (/^\/moves\/[\w-]+$/.test(p) && m === "DELETE") || (/^\/bank\/lines\/[\w-]+$/.test(p) && m === "PUT")
      || (p === "/subs" && m !== "DELETE") || (/^\/subs\/[\w-]+$/.test(p) && (m === "PUT" || m === "DELETE"));
    if (!allowed) return fail("No encontrado.", 404);
    if (p === "/businesses") return json({ businesses: [] });
    if (p === "/platforms" && m === "GET") return json({ platforms: [] });
    if (["/cards", "/subs"].includes(p) && m === "GET" && !entSpace(qEnt)) return fail("No encontrado.", 404);
  }
  // Permiso de escritura en empresas (por rol). En los perfiles de finanzas lo decide cada ruta con canSpace.
  const companyDenied = spaceOnly ? null : permissionError(user.role, m, p);
  const sharedRoute = p.startsWith("/personal/") || /^\/(cards|moves|subs|bank\/lines)(\/|$)/.test(p);
  if (companyDenied && !sharedRoute) return fail(companyDenied, 403);
  // Para registros que pueden ser de una empresa o de un perfil: valida según a quién pertenecen
  const recOk = (ent) => (entSpace(ent) ? (writing ? canWriteSpace : canSpace)(entSpace(ent)) : !companyDenied && (!spaceOnly));
  const mySpaceIds = isOwner ? null : acc.spaces;
  // ¿La cuenta está compartida en un perfil al que tiene acceso? (para cambiar algo, en uno que administre)
  const cardInMySpaces = async (cardId) => {
    if (isOwner) return true;
    const ids = acc.spaces.filter((x) => x !== "personal" && (!writing || acc.levels[x] === "admin"));
    if (cardId && (writing ? canWriteSpace("personal") : canSpace("personal"))) { const c = await env.DB.prepare("SELECT 1 FROM cards WHERE id = ? AND (entity_id = 'personal' OR (owner = 'personal' AND COALESCE(entity_id, '') NOT LIKE 'sp:%'))").bind(cardId).first(); if (c) return true; }
    if (!cardId || !ids.length) return false;
    return !!(await env.DB.prepare(`SELECT 1 FROM space_cards WHERE card_id = ? AND space_id IN (${ids.map(() => "?").join(",")}) LIMIT 1`).bind(cardId, ...ids).first());
  };
  if (p.startsWith("/personal/") && !qSpace && !isOwner && !/^\/personal\/(lines|accounts)\//.test(p)) return fail("No encontrado.", 404);
  // Rutas compartidas (tarjetas, movimientos, suscripciones, líneas del banco): se valida el registro concreto
  if (sharedRoute && !p.startsWith("/personal/") && !isOwner) {
    let id, target = null, cardId = null;
    const peek = async () => { try { return req.headers.get("content-type")?.includes("json") ? await req.clone().json() : Object.fromEntries(await req.clone().formData()); } catch { return {}; } };
    if ((id = p.match(/^\/cards\/cycles\/([\w-]+)\/file$/)?.[1])) { const c = await env.DB.prepare("SELECT cd.id, cd.entity_id FROM card_cycles cc JOIN cards cd ON cd.id = cc.card_id WHERE cc.id = ?").bind(id).first(); if (!c) return fail("No encontrado.", 404); cardId = c.id; target = c.entity_id; }
    else if ((id = p.match(/^\/cards\/([\w-]+)$/)?.[1])) { const c = await env.DB.prepare("SELECT entity_id, owner FROM cards WHERE id = ?").bind(id).first(); if (!c) return fail("No encontrado.", 404); cardId = id; target = c.entity_id; }
    else if ((id = p.match(/^\/moves\/([\w-]+)$/)?.[1])) target = (await env.DB.prepare("SELECT entity_id FROM money_moves WHERE id = ?").bind(id).first())?.entity_id;
    else if ((id = p.match(/^\/subs\/([\w-]+)$/)?.[1])) target = (await env.DB.prepare("SELECT entity_id FROM subscriptions WHERE id = ?").bind(id).first())?.entity_id;
    else if ((id = p.match(/^\/bank\/lines\/([\w-]+)$/)?.[1])) { const l = await env.DB.prepare("SELECT entity_id, card_id FROM bank_lines WHERE id = ?").bind(id).first(); target = l?.entity_id; cardId = l?.card_id; }
    else if (m === "GET") target = qEnt;
    else if (["/cards", "/moves", "/subs", "/bank/lines"].includes(p)) target = (await peek()).entity_id;
    const ok = cardId && (target === "personal" || entSpace(target) || p.startsWith("/cards/")) && (await cardInMySpaces(cardId)) && m !== "DELETE" ? true : recOk(target);
    if (!ok) return fail(companyDenied && !entSpace(target) ? companyDenied : "No encontrado.", companyDenied && !entSpace(target) ? 403 : 404);
  }

  if (p === "/me") return json({ user });
  if (p === "/auth/logout" && m === "POST") {
    const token = cookie(req, "sid");
    if (token) await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(token)).run();
    return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0) });
  }

  // Inicio
  if (p === "/dashboard") {
    const [biz, ents, docs, dls, recent, plats, usage] = await Promise.all([
      env.DB.prepare("SELECT b.*, e.name AS entity_name FROM businesses b LEFT JOIN entities e ON e.id = b.entity_id ORDER BY b.sort, b.name").all(),
      env.DB.prepare("SELECT * FROM entities WHERE id != 'personal' ORDER BY id").all(),
      env.DB.prepare("SELECT d.entity_id, d.title, d.expires_on FROM company_docs d WHERE d.version = (SELECT MAX(version) FROM company_docs x WHERE x.group_id = d.group_id)").all(),
      env.DB.prepare("SELECT * FROM deadlines WHERE done = 0 ORDER BY due_on LIMIT 8").all(),
      env.DB.prepare("SELECT i.id, i.title, i.invoice_number, i.issue_date, i.created_at, i.status, b.name AS business, b.entity_id, s.name AS supplier FROM invoices i JOIN businesses b ON b.id = i.business_id LEFT JOIN suppliers s ON s.id = i.supplier_id ORDER BY i.created_at DESC LIMIT 40").all(),
      env.DB.prepare("SELECT * FROM platforms ORDER BY sort").all(),
      env.DB.prepare("SELECT COALESCE(SUM(size),0) AS bytes, COUNT(*) AS n FROM files").first(),
    ]);
    const entities = ents.results.map((e) => {
      const mine = docs.results.filter((d) => d.entity_id === e.id);
      const issues = mine.filter((d) => docStatus(d.expires_on).key !== "vigente").length;
      return { ...e, details: JSON.parse(e.details || "{}"), docs: mine.length, issues };
    });
    const expiring = docs.results.filter((d) => d.expires_on && docStatus(d.expires_on).key !== "vigente").map((d) => ({ title: d.title, entity_id: d.entity_id, due_on: d.expires_on, kind: "documento" }));
    const taxDue = (await env.DB.prepare("SELECT tp.label, tp.due_date, tp.status, o.name, o.entity_id FROM tax_periods tp JOIN tax_obligations o ON o.id = tp.obligation_id WHERE o.active = 1 AND tp.status = 'pendiente' AND tp.due_date <= ? ORDER BY tp.due_date LIMIT 8").bind(new Date(Date.now() + 90 * 864e5).toISOString().slice(0, 10)).all()).results
      .map((t) => ({ title: `${t.name} · ${t.label}`, entity_id: t.entity_id, due_on: t.due_date, kind: "impuesto", overdue: t.due_date < new Date().toISOString().slice(0, 10) }));
    await ensureCycles(env);
    const cardDue = (await env.DB.prepare("SELECT cc.due_date, c.nickname, c.last4, c.entity_id FROM card_cycles cc JOIN cards c ON c.id = cc.card_id WHERE c.active = 1 AND c.card_type != 'debito' AND cc.paid = 0 AND cc.due_date <= ? AND cc.closing_date <= ? ORDER BY cc.due_date LIMIT 6").bind(new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10), new Date().toISOString().slice(0, 10)).all()).results
      .map((c) => ({ title: `Pagar el total de la tarjeta ${c.nickname} •••• ${c.last4}`, due_on: c.due_date, kind: "tarjeta", entity_id: c.entity_id || null, link: c.entity_id === "personal" ? "#/personal/cuentas" : `#/empresa/${c.entity_id || "llc"}/tarjetas`, overdue: c.due_date < new Date().toISOString().slice(0, 10) }));
    const staleLots = (await env.DB.prepare("SELECT l.id, l.business_id, l.name, l.stage, l.dates, l.created_at, b.entity_id FROM lots l JOIN businesses b ON b.id = l.business_id WHERE l.stage IN ('comprado','etiquetado')").all()).results
      .map((l) => ({ ...l, d: JSON.parse(l.dates || "{}").comprado || l.created_at.slice(0, 10) })).filter((l) => (Date.now() - new Date(l.d)) / 864e5 > 14)
      .map((l) => ({ title: `${l.name}: lleva ${Math.floor((Date.now() - new Date(l.d)) / 864e5)} días sin enviarse a Amazon`, due_on: l.d, kind: "lote", entity_id: l.entity_id, link: `#/negocio/${l.business_id}/lotes`, overdue: true }));
    const caseDue = (await env.DB.prepare("SELECT c.id, c.business_id, c.title, c.case_number, c.due_date, b.entity_id FROM amazon_cases c JOIN businesses b ON b.id = c.business_id WHERE c.status = 'abierto' AND c.due_date IS NOT NULL").all()).results
      .map((c) => ({ title: `Caso de Amazon: ${c.title}${c.case_number ? " (" + c.case_number + ")" : ""}`, due_on: c.due_date, kind: "caso", entity_id: c.entity_id, link: `#/negocio/${c.business_id}/casos?c=${c.id}`, overdue: c.due_date < new Date().toISOString().slice(0, 10) }));
    const all = [...dls.results.map((d) => ({ title: d.title, entity_id: d.entity_id, due_on: d.due_on, kind: "fecha", id: d.id })), ...expiring, ...taxDue, ...cardDue, ...staleLots, ...caseDue].sort((a, b) => a.due_on.localeCompare(b.due_on));
    const ent = url.searchParams.get("entity");
    const mine = (x) => !ent || !x.entity_id || x.entity_id === ent;
    const today = new Date().toISOString().slice(0, 10);
    const byEntity = Object.fromEntries(entities.map((e) => [e.id, { businesses: biz.results.filter((b) => b.entity_id === e.id).length, upcoming: all.filter((x) => !x.entity_id || x.entity_id === e.id).length, overdue: all.filter((x) => (!x.entity_id || x.entity_id === e.id) && (x.overdue || x.due_on < today)).length }]));
    const bizIds = new Set(biz.results.filter((b) => !ent || b.entity_id === ent).map((b) => b.id));
    return json({ businesses: biz.results.filter((b) => !ent || b.entity_id === ent), all_businesses: biz.results, entities: entities.map((e) => ({ ...e, summary: byEntity[e.id] })), upcoming: all.filter(mine).slice(0, 10), recent: recent.results.filter((r) => !ent || r.entity_id === ent).slice(0, 6),
      platforms: plats.results.filter((p) => !ent || !p.business_id || bizIds.has(p.business_id)), usage: { ...usage, free: STORAGE_FREE_BYTES } });
  }

  let mm0;
  // Logo de cada empresa (opcional; si no hay, la aplicación usa el ícono de Starkum)
  if ((mm0 = p.match(/^\/entities\/(llc|sas)\/logo$/))) {
    const key = "brand/entity-" + mm0[1];
    if (m === "GET") { const o = await env.FILES.get(key); return o ? new Response(o.body, { headers: { "content-type": o.httpMetadata?.contentType || "image/png", "cache-control": "private, max-age=300" } }) : new Response("", { status: 404 }); }
    if (m === "POST") {
      const fd = await req.formData(); const f = fd.get("file");
      if (!f || !f.size || f.size > 2 * 1024 * 1024 || !/^image\//.test(f.type)) return fail("Sube una imagen de hasta 2 MB.");
      await env.FILES.put(key, await f.arrayBuffer(), { httpMetadata: { contentType: f.type } });
      return json({ ok: true });
    }
    if (m === "DELETE") { await env.FILES.delete(key); return json({ ok: true }); }
  }
  // Ícono PNG de la intranet para el celular (se genera en el navegador a partir del emblema)
  if (p === "/brand/app-icon" && m === "POST") {
    if (!isAdmin) return fail("Solo el administrador.", 403);
    const fd = await req.formData(); const f = fd.get("file");
    if (!f || !f.size || f.size > 1024 * 1024 || f.type !== "image/png") return fail("Sube un PNG de hasta 1 MB.");
    await env.FILES.put("brand/app-icon.png", await f.arrayBuffer(), { httpMetadata: { contentType: "image/png" } });
    return json({ ok: true });
  }
  // Empresas
  if (p === "/entities") {
    await seedSpaces(env);
    const base = (await env.DB.prepare("SELECT * FROM entities ORDER BY CASE id WHEN 'llc' THEN 1 WHEN 'sas' THEN 2 ELSE 3 END").all()).results
      .filter((e) => (e.id === "personal" ? canSpace("personal") : !spaceOnly)).map((e) => ({ ...e, details: JSON.parse(e.details || "{}"), ...(e.id === "personal" ? { level: canWriteSpace("personal") ? "admin" : "viewer", ...(isOwner ? {} : { name: "Finanzas Jonth", country: "Finanzas personales" }) } : {}) }));
    const sps = (await listSpaces(env)).filter((x) => canSpace(x.id)).map((x) => ({ id: "sp:" + x.id, name: x.name, country: "Finanzas personales", details: {}, kind: "space", person: x.person, level: canWriteSpace(x.id) ? "admin" : "viewer" }));
    return json({ entities: [...base, ...sps], folders: FOLDERS, owner: isOwner });
  }
  let mm;
  if ((mm = p.match(/^\/entities\/([a-z]+)$/)) && m === "PUT") {
    const b = await body();
    await env.DB.prepare("UPDATE entities SET details = ? WHERE id = ?").bind(JSON.stringify(b.details || {}), mm[1]).run();
    return json({ ok: true });
  }

  // Documentos de empresas
  if (p === "/docs" && m === "GET") {
    const ent = url.searchParams.get("entity") || "llc";
    const rows = (await env.DB.prepare("SELECT d.*, f.filename, f.mime, f.size, c.nickname AS card, c.last4 AS card_last4, c.card_type, c.issuer AS card_issuer FROM company_docs d LEFT JOIN files f ON f.id = d.file_id LEFT JOIN cards c ON c.id = d.card_id WHERE d.entity_id = ? ORDER BY d.folder, d.title, d.version DESC").bind(ent).all()).results;
    const groups = {};
    for (const r of rows) (groups[r.group_id] ||= []).push(r);
    const docs = Object.values(groups).map((v) => ({ ...v[0], versions: v.length, history: v.map((x) => ({ id: x.id, version: x.version, file_id: x.file_id, filename: x.filename, created_at: x.created_at })), state: docStatus(v[0].expires_on) }));
    return json({ docs, folders: FOLDERS });
  }
  if (p === "/docs" && m === "POST") {
    const fd = await req.formData();
    const file = fd.get("file");
    const fileId = file && file.size ? await storeFile(env, user, file, fd.get("original_size")) : null;
    let group = fd.get("group_id"); let version = 1;
    const prev = group ? await env.DB.prepare("SELECT * FROM company_docs WHERE group_id = ? ORDER BY version DESC LIMIT 1").bind(group).first() : null;
    if (prev) version = prev.version + 1; else group = uid();
    const entity = fd.get("entity_id") || prev?.entity_id;
    if (!entOk(entity)) return fail("Empresa no válida.");
    let title = String(fd.get("title") || prev?.title || "").trim();
    const autoTitle = !title;
    if (autoTitle) title = titleFromFilename(file && file.name) || "Documento sin nombre";
    const folder = FOLDERS.includes(fd.get("folder")) ? fd.get("folder") : prev?.folder || FOLDERS[0];
    const id = uid();
    await env.DB.prepare("INSERT INTO company_docs (id, group_id, entity_id, folder, title, issued_on, expires_on, file_id, notes, version, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .bind(id, group, entity, folder, title, isoDate(fd.get("issued_on")), isoDate(fd.get("expires_on")), fileId, fd.get("notes") || null, version, now()).run();
    return json({ id, group_id: group, version, auto_title: autoTitle });
  }
  if ((mm = p.match(/^\/docs\/([\w-]+)$/)) && m === "PUT") {
    const b = await body();
    await env.DB.prepare("UPDATE company_docs SET title = ?, folder = ?, issued_on = ?, expires_on = ?, notes = ? WHERE id = ?")
      .bind(b.title, FOLDERS.includes(b.folder) ? b.folder : FOLDERS[0], isoDate(b.issued_on), isoDate(b.expires_on), b.notes || null, mm[1]).run();
    return json({ ok: true });
  }

  if ((mm = p.match(/^\/docs\/([\w-]+)\/link$/)) && m === "POST") {
    if (!isAdmin) return fail("Solo el administrador puede vincular estados de cuenta.", 403);
    const b = await body();
    if (!b.card_id) { await env.DB.prepare("UPDATE company_docs SET card_id = NULL WHERE id = ?").bind(mm[1]).run(); return json({ ok: true }); }
    const r = await linkStatement(env, mm[1], b.card_id, b.closing_date);
    if (!r) return fail("Elige la cuenta o tarjeta y la fecha de corte.");
    return json({ ok: true, linked: r });
  }
  if ((mm = p.match(/^\/docs\/([\w-]+)\/extract$/)) && m === "POST") {
    const b = await body();
    const doc = await env.DB.prepare("SELECT * FROM company_docs WHERE id = ?").bind(mm[1]).first();
    if (!doc) return fail("Documento no encontrado.", 404);
    if (b.image && b.image.length > 6_000_000) return fail("La imagen para leer es demasiado grande.");
    let x;
    try { x = await runDocModel(env, b); } catch (e) { return fail(e.message || "No se pudo leer el documento.", 502); }
    if (!x || typeof x !== "object") return fail("No se pudieron leer datos de este documento.", 422);
    const ent = await env.DB.prepare("SELECT * FROM entities WHERE id = ?").bind(doc.entity_id).first();
    const details = JSON.parse(ent.details || "{}");
    const c = x.company || {};
    const map = doc.entity_id === "llc"
      ? [["Nombre legal", c.legal_name], ["EIN", c.ein], ["Estado", c.state], ["Dirección", c.address], ["Cuenta Illinois (IDOR)", c.state_account_id], ["Fecha de constitución", isoDate(c.formation_date)], ["Agente registrado", c.registered_agent]]
      : [["Razón social", c.legal_name], ["NIT", c.nit || c.ein], ["Dirección", c.address], ["Fecha de constitución", isoDate(c.formation_date)]];
    const filled = [];
    for (const [k, v] of map) {
      const val = String(v || "").trim();
      if (!val) continue;
      if (!details[k] || !String(details[k]).trim()) { details[k] = val; filled.push(k); }
    }
    if (filled.length) await env.DB.prepare("UPDATE entities SET details = ? WHERE id = ?").bind(JSON.stringify(details), doc.entity_id).run();
    const upd = [];
    if (!doc.issued_on && isoDate(x.issued_on)) upd.push(["issued_on", isoDate(x.issued_on)]);
    if (!doc.expires_on && isoDate(x.expires_on)) upd.push(["expires_on", isoDate(x.expires_on)]);
    for (const [k, v] of upd) await env.DB.prepare(`UPDATE company_docs SET ${k} = ? WHERE group_id = ? AND version = ?`).bind(v, doc.group_id, doc.version).run();
    let title = null;
    const sug = String(x.suggested_title || "").replace(/\s+/g, " ").trim().slice(0, 80);
    if ((b.auto_title || doc.title === "Documento sin nombre") && sug) { await env.DB.prepare("UPDATE company_docs SET title = ? WHERE group_id = ?").bind(sug, doc.group_id).run(); title = sug; }
    let obligation = null;
    let taxReturn = null;
    const tr = Object.assign({}, returnFromText(b.text) || {}, ...Object.entries(x.tax_return && typeof x.tax_return === "object" ? x.tax_return : {}).filter(([, v]) => v !== "" && v != null).map(([k, v]) => ({ [k]: v })));
    if (tr.period_end) taxReturn = await registerReturn(env, doc.entity_id, tr, doc);
    else if (x.tax_obligation && typeof x.tax_obligation === "object") obligation = await createObligation(env, doc.entity_id, x.tax_obligation, doc.id);
    // Estado de cuenta: se liga solo a la cuenta o tarjeta de débito del mismo banco
    let statement = null;
    if (doc.folder === "Bancarios" || /bank_statement|statement/i.test(String(x.doc_type || ""))) {
      const f = doc.file_id ? await env.DB.prepare("SELECT filename FROM files WHERE id = ?").bind(doc.file_id).first() : null;
      const si = statementInfo(`${b.text || ""} ${x.suggested_title || ""} ${doc.title}`, f?.filename);
      const closing = si.period_end || isoDate(x.issued_on);
      if (si.bank && closing) {
        const cards = (await env.DB.prepare("SELECT * FROM cards WHERE (entity_id = ? OR entity_id IS NULL OR entity_id = '') AND active = 1").bind(doc.entity_id).all()).results.filter((c) => bankKey(c.issuer) === si.bank);
        const debit = cards.filter((c) => c.card_type === "debito");
        const pick = debit.length === 1 ? debit[0] : cards.length === 1 ? cards[0] : null;
        if (pick) statement = await linkStatement(env, doc.id, pick.id, closing);
      }
    }
    return json({ statement, filled, dates: upd.map((u) => u[0]), obligation, tax_return: taxReturn, title, doc_type: x.doc_type || "", suggested_title: x.suggested_title || "", suggested_folder: FOLDERS.includes(x.suggested_folder) ? x.suggested_folder : null });
  }

  // Declaraciones por período
  if (p === "/tax" && m === "GET") {
    const ent = url.searchParams.get("entity");
    const obs = (await env.DB.prepare("SELECT * FROM tax_obligations WHERE entity_id = ? AND active = 1 ORDER BY created_at").bind(ent).all()).results;
    for (const ob of obs) await generatePeriods(env, ob);
    const periods = obs.length ? (await env.DB.prepare(`SELECT tp.*, rf.filename AS return_name, pf.filename AS payment_name FROM tax_periods tp LEFT JOIN files rf ON rf.id = tp.return_file_id LEFT JOIN files pf ON pf.id = tp.payment_file_id WHERE tp.obligation_id IN (${obs.map(() => "?").join(",")}) ORDER BY tp.period_start DESC`).bind(...obs.map((o) => o.id)).all()).results : [];
    return json({ obligations: obs.map((o) => ({ ...o, periods: periods.filter((pp) => pp.obligation_id === o.id).map((pp) => ({ ...pp, state: periodState(pp) })) })) });
  }
  if (p === "/tax/obligations" && m === "POST") {
    const b = await body();
    if (!entOk(b.entity_id)) return fail("Empresa no válida.");
    const r = await createObligation(env, b.entity_id, { ...b, effective_date: b.start_date }, null);
    if (!r) return fail("Escribe el nombre y la fecha de inicio.");
    return json(r);
  }
  if ((mm = p.match(/^\/tax\/obligations\/([\w-]+)$/)) && m === "DELETE") {
    if (!isAdmin) return fail("Solo el administrador puede eliminar obligaciones.", 403);
    const files = (await env.DB.prepare("SELECT return_file_id, payment_file_id FROM tax_periods WHERE obligation_id = ?").bind(mm[1]).all()).results;
    for (const f of files) { await removeFile(f.return_file_id); await removeFile(f.payment_file_id); }
    await env.DB.batch([env.DB.prepare("DELETE FROM tax_periods WHERE obligation_id = ?").bind(mm[1]), env.DB.prepare("DELETE FROM tax_obligations WHERE id = ?").bind(mm[1])]);
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/tax\/periods\/([\w-]+)$/)) && m === "PUT") {
    const b = await body();
    const st = ["pendiente", "presentada", "pagada", "no_aplica"].includes(b.status) ? b.status : "pendiente";
    await env.DB.prepare("UPDATE tax_periods SET status = ?, amount = ?, filed_on = ?, notes = ? WHERE id = ?").bind(st, num(b.amount), isoDate(b.filed_on), b.notes || null, mm[1]).run();
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/tax\/periods\/([\w-]+)\/file$/)) && m === "POST") {
    const fd = await req.formData();
    const kind = fd.get("kind") === "payment" ? "payment" : "return";
    const per = await env.DB.prepare("SELECT * FROM tax_periods WHERE id = ?").bind(mm[1]).first();
    if (!per) return fail("Período no encontrado.", 404);
    const fid = await storeFile(env, user, fd.get("file"), fd.get("original_size"));
    const old = kind === "payment" ? per.payment_file_id : per.return_file_id;
    const newStatus = kind === "payment" ? "pagada" : per.status === "pagada" ? "pagada" : "presentada";
    await env.DB.prepare(`UPDATE tax_periods SET ${kind === "payment" ? "payment_file_id" : "return_file_id"} = ?, status = ?, filed_on = COALESCE(filed_on, ?), amount = COALESCE(?, amount) WHERE id = ?`)
      .bind(fid, newStatus, new Date().toISOString().slice(0, 10), num(fd.get("amount")), per.id).run();
    if (old && isAdmin) await removeFile(old);
    return json({ ok: true, status: newStatus });
  }

  // Fechas importantes
  if (p === "/deadlines" && m === "POST") {
    const b = await body();
    if (!b.title || !isoDate(b.due_on)) return fail("Escribe el nombre y la fecha.");
    await env.DB.prepare("INSERT INTO deadlines (id, title, entity_id, due_on, notes, created_at) VALUES (?,?,?,?,?,?)").bind(uid(), b.title, b.entity_id || null, isoDate(b.due_on), b.notes || null, now()).run();
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/deadlines\/([\w-]+)$/)) && m === "PUT") {
    const b = await body();
    await env.DB.prepare("UPDATE deadlines SET done = ? WHERE id = ?").bind(b.done ? 1 : 0, mm[1]).run();
    return json({ ok: true });
  }

  // Negocios
  if (p === "/businesses" && m === "GET") return json({ businesses: (await env.DB.prepare("SELECT b.*, e.name AS entity_name FROM businesses b LEFT JOIN entities e ON e.id = b.entity_id ORDER BY b.sort, b.name").all()).results });
  if (p === "/businesses" && m === "POST") {
    const b = await body();
    const name = String(b.name || "").trim();
    if (!name) return fail("Escribe el nombre del negocio.");
    const id = name.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || uid();
    const exists = await env.DB.prepare("SELECT id FROM businesses WHERE id = ?").bind(id).first();
    if (exists) return fail("Ya existe un negocio con ese nombre.");
    await env.DB.prepare("INSERT INTO businesses (id, name, entity_id, kind, status, description, sort, created_at) VALUES (?,?,?,?,?,?,?,?)")
      .bind(id, name, ["llc", "sas"].includes(b.entity_id) ? b.entity_id : null, b.kind || "general", "activo", b.description || "", 99, now()).run();
    return json({ id });
  }
  if ((mm = p.match(/^\/businesses\/([\w-]+)$/)) && m === "GET") {
    const biz = await env.DB.prepare("SELECT b.*, e.name AS entity_name FROM businesses b LEFT JOIN entities e ON e.id = b.entity_id WHERE b.id = ?").bind(mm[1]).first();
    if (!biz) return fail("Negocio no encontrado.", 404);
    const [plats, stats] = await Promise.all([
      env.DB.prepare("SELECT * FROM platforms WHERE business_id = ? ORDER BY sort").bind(mm[1]).all(),
      env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(total),0) AS total, SUM(CASE WHEN status='por_revisar' THEN 1 ELSE 0 END) AS pending FROM invoices WHERE business_id = ?").bind(mm[1]).first(),
    ]);
    return json({ business: biz, platforms: plats.results, stats });
  }
  if ((mm = p.match(/^\/businesses\/([\w-]+)$/)) && m === "PUT") {
    const b = await body();
    await env.DB.prepare("UPDATE businesses SET name = ?, entity_id = ?, status = ?, description = ? WHERE id = ?")
      .bind(b.name, ["llc", "sas"].includes(b.entity_id) ? b.entity_id : null, b.status || "activo", b.description || "", mm[1]).run();
    return json({ ok: true });
  }

  // Plataformas
  if (p === "/platforms" && m === "GET") {
    const [plats, pols] = await Promise.all([
      env.DB.prepare("SELECT p.*, b.name AS business_name FROM platforms p LEFT JOIN businesses b ON b.id = p.business_id ORDER BY p.sort").all(),
      env.DB.prepare("SELECT po.*, p.name AS platform_name, b.name AS business_name FROM policies po LEFT JOIN platforms p ON p.id = po.platform_id LEFT JOIN businesses b ON b.id = p.business_id ORDER BY COALESCE(po.happened_on, po.created_at) DESC LIMIT 30").all(),
    ]);
    return json({ platforms: plats.results, policies: pols.results });
  }
  if ((mm = p.match(/^\/platforms\/([\w-]+)$/)) && m === "PUT") {
    const b = await body();
    const st = ["sin_cuenta", "por_conectar", "conectada"].includes(b.status) ? b.status : "sin_cuenta";
    await env.DB.prepare("UPDATE platforms SET business_id = ?, status = ? WHERE id = ?").bind(b.business_id || null, st, mm[1]).run();
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/platforms\/([\w-]+)\/business$/)) && m === "POST") {
    const plat = await env.DB.prepare("SELECT * FROM platforms WHERE id = ?").bind(mm[1]).first();
    if (!plat) return fail("Plataforma no encontrada.", 404);
    if (plat.business_id && (await env.DB.prepare("SELECT id FROM businesses WHERE id = ?").bind(plat.business_id).first())) return json({ id: plat.business_id, existed: true });
    const b = await body();
    let id = plat.id; let n = 1;
    while (await env.DB.prepare("SELECT id FROM businesses WHERE id = ?").bind(id).first()) id = `${plat.id}-${++n}`;
    const kind = ["shopify", "woocommerce"].includes(plat.id) ? "tienda" : "reventa";
    await env.DB.batch([
      env.DB.prepare("INSERT INTO businesses (id, name, entity_id, kind, status, description, sort, created_at) VALUES (?,?,?,?,?,?,?,?)")
        .bind(id, plat.name, ["llc", "sas"].includes(b.entity_id) ? b.entity_id : null, kind, "activo", kind === "tienda" ? "Tienda propia" : "Marketplace · " + (plat.region || ""), 50 + plat.sort, now()),
      env.DB.prepare("UPDATE platforms SET business_id = ? WHERE id = ?").bind(id, plat.id),
    ]);
    return json({ id });
  }
  if (p === "/policies" && m === "POST") {
    const b = await body();
    if (!b.title) return fail("Describe el cambio de política.");
    await env.DB.prepare("INSERT INTO policies (id, platform_id, title, happened_on, url, notes, created_at) VALUES (?,?,?,?,?,?,?)").bind(uid(), b.platform_id || null, b.title, isoDate(b.happened_on), b.url || null, b.notes || null, now()).run();
    return json({ ok: true });
  }

  // Proveedores
  if (p === "/suppliers" && m === "GET" && url.searchParams.get("entity")) {
    const ent = url.searchParams.get("entity");
    const rows = (await env.DB.prepare(`SELECT s.*, sb.name AS home_business,
        (SELECT COUNT(*) FROM invoices i WHERE i.supplier_id = s.id) AS invoices,
        (SELECT COALESCE(SUM(total),0) FROM invoices i WHERE i.supplier_id = s.id AND substr(i.issue_date,1,4) = ?2) AS year_total,
        (SELECT GROUP_CONCAT(DISTINCT b.name) FROM invoices i JOIN businesses b ON b.id = i.business_id WHERE i.supplier_id = s.id) AS used_in
      FROM suppliers s JOIN businesses sb ON sb.id = s.business_id WHERE sb.entity_id = ?1 ORDER BY s.name`).bind(ent, String(new Date().getFullYear())).all()).results;
    return json({ suppliers: rows.map((s) => ({ ...s, platforms: JSON.parse(s.platforms || "[]") })) });
  }
  if (p === "/suppliers" && m === "GET") {
    const biz = url.searchParams.get("business");
    // Los proveedores se comparten entre los negocios de la misma empresa (un mayorista puede surtir Amazon y Walmart)
    const rows = (await env.DB.prepare(`SELECT s.*, sb.name AS home_business,
        (SELECT COUNT(*) FROM invoices i WHERE i.supplier_id = s.id AND i.business_id = ?1) AS invoices,
        (SELECT COALESCE(SUM(total),0) FROM invoices i WHERE i.supplier_id = s.id AND i.business_id = ?1 AND substr(i.issue_date,1,4) = ?2) AS year_total
      FROM suppliers s JOIN businesses sb ON sb.id = s.business_id
      WHERE s.business_id = ?1 OR (sb.entity_id IS NOT NULL AND sb.entity_id = (SELECT entity_id FROM businesses WHERE id = ?1))
      ORDER BY s.name`).bind(biz, String(new Date().getFullYear())).all()).results;
    return json({ suppliers: rows.map((s) => ({ ...s, platforms: JSON.parse(s.platforms || "[]") })) });
  }
  const supFields = ["name", "kind", "contact_name", "email", "phone", "website", "address", "tax_id", "brands", "min_order", "payment_terms", "brand_auth", "notes", "status", "amazon_policy", "location", "risk", "priority"];
  if (p === "/suppliers" && m === "POST") {
    const b = await body();
    if (!b.business_id && b.entity_id) b.business_id = (await env.DB.prepare("SELECT id FROM businesses WHERE entity_id = ? ORDER BY sort, name LIMIT 1").bind(b.entity_id).first())?.id;
    if (!String(b.name || "").trim() || !b.business_id) return fail("Escribe el nombre del proveedor.");
    const id = uid();
    await env.DB.prepare(`INSERT INTO suppliers (id, business_id, ${supFields.join(", ")}, platforms, created_at) VALUES (?, ?, ${supFields.map(() => "?").join(", ")}, ?, ?)`)
      .bind(id, b.business_id, ...supFields.map((f) => (f === "brand_auth" ? b[f] || "pendiente" : b[f] ?? null)), JSON.stringify(b.platforms || []), now()).run();
    return json({ id });
  }
  if ((mm = p.match(/^\/suppliers\/([\w-]+)$/)) && m === "PUT") {
    const b = await body();
    await env.DB.prepare(`UPDATE suppliers SET ${supFields.map((f) => f + " = ?").join(", ")}, platforms = ?, status_by = 'manual' WHERE id = ?`)
      .bind(...supFields.map((f) => (f === "brand_auth" ? b[f] || "pendiente" : b[f] ?? null)), JSON.stringify(b.platforms || []), mm[1]).run();
    return json({ ok: true });
  }
  // Cambiar la clasificación. Al pasar a Herramientas/Suscripciones, sus facturas cuentan como facturas de suscripción
  // y se ligan a la herramienta con el mismo nombre en Suscripciones (si existe).
  if ((mm = p.match(/^\/suppliers\/([\w-]+)\/kind$/)) && m === "PUT") {
    const b = await body();
    const kinds = ["Fabricante", "Distribuidor autorizado", "Mayorista", "Liquidación", "Arbitraje", "Herramientas/Suscripciones", "Otro"];
    if (!kinds.includes(b.kind)) return fail("Clasificación no válida.");
    const sup = await env.DB.prepare("SELECT s.id, s.name, s.status, s.kind, bz.entity_id FROM suppliers s LEFT JOIN businesses bz ON bz.id = s.business_id WHERE s.id = ?").bind(mm[1]).first();
    if (!sup) return fail("Proveedor no encontrado.", 404);
    const tool = b.kind === "Herramientas/Suscripciones";
    await env.DB.prepare("UPDATE suppliers SET kind = ?, status = ? WHERE id = ?").bind(b.kind, tool && (!sup.status || sup.status === "investigar") ? "activo" : sup.status, sup.id).run();
    let moved = 0, linked = null;
    if (tool) {
      moved = (await env.DB.prepare("UPDATE invoices SET kind = 'suscripción' WHERE supplier_id = ? AND kind IN ('factura', 'recibo', 'otro')").bind(sup.id).run()).meta?.changes || 0;
      const key = normName(sup.name).split(" ")[0];
      const subs = key && key.length >= 3 ? (await env.DB.prepare("SELECT * FROM subscriptions WHERE entity_id = ?").bind(sup.entity_id || "llc").all()).results.filter((x) => normName(x.name).includes(key)) : [];
      if (subs.length === 1) {
        const sub = subs[0]; linked = sub.name;
        await env.DB.prepare("UPDATE invoices SET sub_id = ? WHERE supplier_id = ? AND sub_id IS NULL").bind(sub.id, sup.id).run();
        const last = await env.DB.prepare("SELECT total, currency, issue_date, card_id FROM invoices WHERE supplier_id = ? AND total > 0 ORDER BY issue_date DESC LIMIT 1").bind(sup.id).first();
        if (last && sub.cycle !== "gratis" && (!(sub.amount > 0) || !sub.charge_date))
          await env.DB.prepare("UPDATE subscriptions SET amount = ?, currency = ?, charge_date = COALESCE(NULLIF(charge_date,''), ?), card_id = COALESCE(card_id, ?) WHERE id = ?").bind(last.total, last.currency || "USD", last.issue_date || "", last.card_id || null, sub.id).run();
      }
    } else if (sup.kind === "Herramientas/Suscripciones") {
      moved = (await env.DB.prepare("UPDATE invoices SET kind = 'factura', sub_id = NULL WHERE supplier_id = ? AND kind = 'suscripción'").bind(sup.id).run()).meta?.changes || 0;
    }
    return json({ ok: true, invoices: moved, linked });
  }
  if ((mm = p.match(/^\/suppliers\/([\w-]+)\/status$/)) && m === "PUT") {
    const b = await body();
    if (!SUP_STATUS.includes(b.status)) return fail("Estado no válido.");
    await env.DB.prepare("UPDATE suppliers SET status = ?, status_by = 'manual' WHERE id = ?").bind(b.status, mm[1]).run();
    return json({ ok: true });
  }

  // Tarjetas (solo últimos 4 dígitos; nunca el número completo ni la imagen)
  if (p === "/cards" && m === "GET") {
    await ensureCycles(env);
    const [cards, cycles, uses] = await Promise.all([
      (entSpace(url.searchParams.get("entity")) ? { all: async () => ({ results: await spaceCards(env, entSpace(url.searchParams.get("entity"))) }) }
        : url.searchParams.get("entity") === "personal" ? env.DB.prepare("SELECT * FROM cards WHERE active = 1 AND (entity_id = 'personal' OR (owner = 'personal' AND COALESCE(entity_id, '') NOT LIKE 'sp:%')) ORDER BY others_money, nickname")
        : url.searchParams.get("entity") ? env.DB.prepare("SELECT * FROM cards WHERE active = 1 AND COALESCE(entity_id, '') != 'personal' AND (entity_id IS NULL OR entity_id = '' OR entity_id = ?) ORDER BY nickname").bind(url.searchParams.get("entity")) : env.DB.prepare("SELECT * FROM cards WHERE active = 1 AND COALESCE(entity_id, '') != 'personal' ORDER BY nickname")).all(),
      env.DB.prepare("SELECT cc.*, f.filename FROM card_cycles cc LEFT JOIN files f ON f.id = cc.file_id ORDER BY cc.closing_date DESC").all(),
      env.DB.prepare("SELECT card_id, COUNT(*) AS n, COALESCE(SUM(total),0) AS total FROM invoices WHERE card_id IS NOT NULL GROUP BY card_id").all(),
    ]);
    return json({ cards: cards.results.map((c) => ({ ...c, cycles: cycles.results.filter((x) => x.card_id === c.id), uses: uses.results.find((u) => u.card_id === c.id) || { n: 0, total: 0 } })) });
  }
  if (p === "/cards/read" && m === "POST") {
    const b = await body();
    if (!b.image || b.image.length > 6_000_000) return fail("Falta la foto de la tarjeta o es demasiado grande.");
    try { return json({ card: await readCard(env, b.image) }); } catch (e) { return fail(e.message || "No se pudo leer la tarjeta.", 502); }
  }
  if ((p === "/cards" && m === "POST") || ((mm = p.match(/^\/cards\/([\w-]+)$/)) && m === "PUT")) {
    const b = await body();
    const last4 = String(b.last4 || "").replace(/\D/g, "");
    if (last4.length !== 4) return fail("Escribe solo los últimos 4 dígitos de la tarjeta.");
    if (!String(b.nickname || "").trim()) return fail("Ponle un nombre corto a la tarjeta (por ejemplo, Chase personal).");
    const day = (v) => { const n = parseInt(v, 10); return n >= 1 && n <= 31 ? n : null; };
    const vals = [String(b.nickname).trim().slice(0, 60), b.issuer || null, NETWORKS.includes(b.network) ? b.network : null, b.holder || null, last4, day(b.exp_month) && day(b.exp_month) <= 12 ? day(b.exp_month) : null, Number(b.exp_year) > 2000 ? Number(b.exp_year) : null, b.owner === "empresa" ? "empresa" : "personal", b.entity_id || null, day(b.closing_day), day(b.due_day), num(b.credit_limit), b.notes || null, ["debito", "prestamo"].includes(b.card_type) ? b.card_type : "credito"];
    // Una cuenta compartida desde otro perfil conserva a quién pertenece aunque se edite desde aquí
    if (m === "PUT") { const old = await env.DB.prepare("SELECT entity_id, owner FROM cards WHERE id = ?").bind(mm[1]).first(); if (old && old.entity_id !== b.entity_id && entSpace(b.entity_id)) { vals[7] = old.owner; vals[8] = old.entity_id; } }
    if (entSpace(b.entity_id) && entSpace(b.entity_id) !== "personal") vals[7] = "personal";
    const cur = ["USD", "VES", "COP"].includes(b.currency) ? b.currency : null;
    if (m === "POST") { const id = uid(); await env.DB.prepare("INSERT INTO cards (id, nickname, issuer, network, holder, last4, exp_month, exp_year, owner, entity_id, closing_day, due_day, credit_limit, notes, card_type, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").bind(id, ...vals, now()).run();
      const sp = entSpace(b.entity_id) && entSpace(b.entity_id) !== "personal" ? await getSpace(env, entSpace(b.entity_id)) : null;
      if (cur || sp) await env.DB.prepare("UPDATE cards SET currency = COALESCE(?, currency), money_owner = COALESCE(?, money_owner) WHERE id = ?").bind(cur, sp ? sp.person : null, id).run();
      return json({ id }); }
    if (cur) await env.DB.prepare("UPDATE cards SET currency = ? WHERE id = ?").bind(cur, mm[1]).run();
    await env.DB.prepare("UPDATE cards SET nickname = ?, issuer = ?, network = ?, holder = ?, last4 = ?, exp_month = ?, exp_year = ?, owner = ?, entity_id = ?, closing_day = ?, due_day = ?, credit_limit = ?, notes = ?, card_type = ? WHERE id = ?").bind(...vals, mm[1]).run();
    await env.DB.prepare("DELETE FROM card_cycles WHERE card_id = ? AND paid = 0 AND file_id IS NULL AND closing_date >= ?").bind(mm[1], new Date().toISOString().slice(0, 10)).run();
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/cards\/([\w-]+)$/)) && m === "DELETE") {
    const files = (await env.DB.prepare("SELECT file_id FROM card_cycles WHERE card_id = ? AND file_id IS NOT NULL").bind(mm[1]).all()).results;
    await env.DB.batch([env.DB.prepare("UPDATE invoices SET card_id = NULL WHERE card_id = ?").bind(mm[1]), env.DB.prepare("UPDATE company_docs SET card_id = NULL WHERE card_id = ?").bind(mm[1]), env.DB.prepare("DELETE FROM card_cycles WHERE card_id = ?").bind(mm[1]), env.DB.prepare("DELETE FROM cards WHERE id = ?").bind(mm[1])]);
    for (const f of files) await dropFileIfUnused(env, f.file_id); // los que también están en Documentos › Bancarios se quedan
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/cards\/cycles\/([\w-]+)$/)) && m === "PUT") {
    const b = await body();
    await env.DB.prepare("UPDATE card_cycles SET paid = ?, paid_on = ?, amount = ? WHERE id = ?").bind(b.paid ? 1 : 0, b.paid ? isoDate(b.paid_on) || new Date().toISOString().slice(0, 10) : null, num(b.amount), mm[1]).run();
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/cards\/cycles\/([\w-]+)\/file$/)) && m === "POST") {
    const fd = await req.formData();
    const cyc = await env.DB.prepare("SELECT file_id FROM card_cycles WHERE id = ?").bind(mm[1]).first();
    if (!cyc) return fail("Ciclo no encontrado.", 404);
    const fileId = await storeFile(env, user, fd.get("file"), fd.get("original_size"));
    await env.DB.prepare("UPDATE card_cycles SET file_id = ? WHERE id = ?").bind(fileId, mm[1]).run();
    if (cyc.file_id) {
      await env.DB.prepare("UPDATE bank_lines SET file_id = ? WHERE file_id = ?").bind(fileId, cyc.file_id).run();
      await env.DB.prepare("UPDATE company_docs SET file_id = ? WHERE file_id = ?").bind(fileId, cyc.file_id).run();
      await dropFileIfUnused(env, cyc.file_id);
    }
    await statementDocFor(env, mm[1]);
    return json({ ok: true, file_id: fileId });
  }

  // Aprobaciones de marca y categoría
  if (p === "/approvals" && m === "GET") {
    const biz = url.searchParams.get("business") || "amazon";
    const b = await env.DB.prepare("SELECT b.*, e.details FROM businesses b LEFT JOIN entities e ON e.id = b.entity_id WHERE b.id = ?").bind(biz).first();
    const det = JSON.parse(b?.details || "{}");
    const legal = det["Nombre legal"] || det["Razón social"] || "";
    const addr = det["Dirección"] || "";
    const rows = (await env.DB.prepare("SELECT * FROM brand_approvals WHERE business_id = ? ORDER BY CASE status WHEN 'por_solicitar' THEN 0 WHEN 'solicitada' THEN 1 WHEN 'aprobada' THEN 2 ELSE 3 END, brand").bind(biz).all()).results;
    const out = [];
    for (const a of rows) {
      const ids = JSON.parse(a.invoice_ids || "[]"); const invoices = [];
      for (const id of ids) {
        const inv = await env.DB.prepare("SELECT i.*, s.name AS supplier FROM invoices i LEFT JOIN suppliers s ON s.id = i.supplier_id WHERE i.id = ?").bind(id).first();
        if (inv) invoices.push(approvalCheck(inv, a, legal, addr));
      }
      out.push({ ...a, invoice_ids: ids, invoices, ready: invoices.some((i) => i.ok) });
    }
    return json({ approvals: out, legal_name: legal, address: addr });
  }
  if ((p === "/approvals" && m === "POST") || ((mm = p.match(/^\/approvals\/([\w-]+)$/)) && m === "PUT")) {
    const b = await body();
    const st = ["por_solicitar", "solicitada", "aprobada", "rechazada"].includes(b.status) ? b.status : "por_solicitar";
    if (m === "POST") {
      if (!String(b.brand || "").trim()) return fail("Escribe la marca o la categoría.");
      await env.DB.prepare("INSERT INTO brand_approvals (id, business_id, brand, category, asin, status, requested_on, decided_on, min_units, invoice_ids, notes, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
        .bind(uid(), b.business_id || "amazon", b.brand.trim(), b.category || null, b.asin || null, st, isoDate(b.requested_on), isoDate(b.decided_on), Math.max(1, parseInt(b.min_units, 10) || 10), JSON.stringify(b.invoice_ids || []), b.notes || null, now()).run();
      return json({ ok: true });
    }
    const a = await env.DB.prepare("SELECT * FROM brand_approvals WHERE id = ?").bind(mm[1]).first(); if (!a) return fail("No encontrada.", 404);
    const v = (k, d) => (b[k] !== undefined ? b[k] : d);
    await env.DB.prepare("UPDATE brand_approvals SET brand = ?, category = ?, asin = ?, status = ?, requested_on = ?, decided_on = ?, min_units = ?, invoice_ids = ?, notes = ? WHERE id = ?")
      .bind(v("brand", a.brand), v("category", a.category), v("asin", a.asin), b.status ? st : a.status, b.requested_on !== undefined ? isoDate(b.requested_on) : a.requested_on, b.decided_on !== undefined ? isoDate(b.decided_on) : a.decided_on,
        b.min_units !== undefined ? Math.max(1, parseInt(b.min_units, 10) || 10) : a.min_units, b.invoice_ids ? JSON.stringify(b.invoice_ids) : a.invoice_ids, v("notes", a.notes), mm[1]).run();
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/approvals\/([\w-]+)$/)) && m === "DELETE") { await env.DB.prepare("DELETE FROM brand_approvals WHERE id = ?").bind(mm[1]).run(); return json({ ok: true }); }

  // Inventario por producto (unidades compradas según facturas y etapa del lote)
  if (p === "/inventory" && m === "GET") {
    const biz = url.searchParams.get("business") || "amazon";
    const rows = (await env.DB.prepare("SELECT i.id, i.items, i.issue_date, i.currency, COALESCE(s.name, i.supplier_name) AS supplier, l.stage, l.name AS lot FROM invoices i LEFT JOIN suppliers s ON s.id = i.supplier_id LEFT JOIN lots l ON l.id = i.lot_id WHERE i.business_id = ? AND i.kind NOT IN ('nota de crédito', 'suscripción')").bind(biz).all()).results;
    const map = new Map();
    const where = (st) => !st || st === "comprado" || st === "etiquetado" ? "casa" : st === "enviado" || st === "recibido" ? "camino" : st === "vendiendo" ? "vendiendo" : "recuperado";
    for (const r of rows) for (const it of JSON.parse(r.items || "[]")) {
      const qty = Number(it.qty) || 0; if (!qty) continue;
      const code = String(it.upc || it.sku || "").trim();
      const key = code ? "c:" + code.replace(/\s+/g, "") : "d:" + normName(it.description || "").slice(0, 60);
      if (key === "d:") continue;
      const e = map.get(key) || { key, upc: it.upc || "", sku: it.sku || "", description: it.description || "", units: 0, cost: 0, by: { casa: 0, camino: 0, vendiendo: 0, recuperado: 0 }, suppliers: new Set(), last_date: null, invoices: new Set() };
      e.units += qty; e.cost += qty * (Number(it.unit_cost) || 0); e.by[where(r.stage)] += qty; if (r.supplier) e.suppliers.add(r.supplier); e.invoices.add(r.id);
      if (!e.description && it.description) e.description = it.description;
      if (r.issue_date && (!e.last_date || r.issue_date > e.last_date)) e.last_date = r.issue_date;
      map.set(key, e);
    }
    const items = [...map.values()].map((e) => ({ ...e, avg_cost: e.units ? e.cost / e.units : null, suppliers: [...e.suppliers], invoices: [...e.invoices] })).sort((a, z) => (z.last_date || "").localeCompare(a.last_date || ""));
    return json({ items });
  }

  // Otros movimientos de dinero de la empresa (ingresos, gastos y transferencias que no son facturas de compra)
  if (p === "/moves" && m === "GET") {
    const ent = url.searchParams.get("entity"); const from = isoDate(url.searchParams.get("from")) || "0000"; const to = isoDate(url.searchParams.get("to")) || "9999";
    const rows = (await env.DB.prepare("SELECT mv.*, c.nickname AS card, c.last4, b.name AS business, f.filename FROM money_moves mv LEFT JOIN cards c ON c.id = mv.card_id LEFT JOIN businesses b ON b.id = mv.business_id LEFT JOIN files f ON f.id = mv.file_id WHERE mv.entity_id = ? AND mv.moved_on BETWEEN ? AND ? ORDER BY mv.moved_on DESC, mv.created_at DESC").bind(ent, from, to).all()).results;
    return json({ moves: rows });
  }
  if (p === "/moves" && m === "POST") {
    const fd = await req.formData(); const g = (k) => { const v = fd.get(k); return v == null || v === "" ? null : String(v); };
    const kind = MOVE_KINDS.includes(g("kind")) ? g("kind") : null;
    const amount = num(g("amount")); const date = isoDate(g("moved_on"));
    if (!kind || !amount || !date || !g("concept") || !entOk(g("entity_id"))) return fail("Completa tipo, fecha, monto y concepto.");
    const file = fd.get("file");
    const fileId = file && file.size ? await storeFile(env, user, file, fd.get("original_size")) : null;
    const moveId = uid();
    await env.DB.prepare("INSERT INTO money_moves (id, entity_id, kind, moved_on, amount, currency, concept, category, card_id, business_id, file_id, notes, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .bind(moveId, g("entity_id"), kind, date, Math.abs(amount), (g("currency") || "USD").toUpperCase().slice(0, 3), g("concept").slice(0, 200), g("category"), g("card_id"), g("business_id"), fileId, g("notes"), user.email, now()).run();
    if (g("bank_line_id")) await env.DB.prepare("UPDATE bank_lines SET status = 'conciliado', match_kind = 'movimiento', match_id = ?, match_label = ?, locked = 1 WHERE id = ?").bind(moveId, g("concept").slice(0, 200), g("bank_line_id")).run();
    return json({ ok: true, id: moveId });
  }
  if ((mm = p.match(/^\/moves\/([\w-]+)$/)) && m === "DELETE") {
    const mv = await env.DB.prepare("SELECT file_id FROM money_moves WHERE id = ?").bind(mm[1]).first();
    if (mv?.file_id) await removeFile(mv.file_id);
    await env.DB.prepare("DELETE FROM money_moves WHERE id = ?").bind(mm[1]).run();
    await env.DB.prepare("UPDATE bank_lines SET status = 'sin_soporte', match_kind = NULL, match_id = NULL, match_label = NULL, locked = 0 WHERE match_kind = 'movimiento' AND match_id = ?").bind(mm[1]).run();
    return json({ ok: true });
  }

  // Suscripciones (por plataforma o generales de la empresa)
  if (p === "/subs" && m === "GET") {
    const ent = url.searchParams.get("entity"); const biz = url.searchParams.get("business"); const withGeneral = url.searchParams.get("general") === "1";
    const bizEnt = biz && withGeneral ? (await env.DB.prepare("SELECT entity_id FROM businesses WHERE id = ?").bind(biz).first())?.entity_id || "" : "";
    const rows = (await env.DB.prepare(`SELECT s.*, c.nickname AS card, c.last4, c.card_type FROM subscriptions s LEFT JOIN cards c ON c.id = s.card_id WHERE ${biz ? "(EXISTS (SELECT 1 FROM json_each(s.platform_ids) j JOIN platforms p ON p.id = j.value WHERE p.business_id = ?) OR (s.entity_id = ? AND s.platform_ids = '[]'))" : "s.entity_id = ?"} ORDER BY s.ended_on IS NOT NULL, s.name`).bind(...(biz ? [biz, bizEnt] : [ent])).all()).results;
    const names = await platNames(env);
    const today = new Date().toISOString().slice(0, 10);
    const invs = rows.length ? (await env.DB.prepare(`SELECT id, sub_id, issue_date, total, currency, invoice_number, status, created_at FROM invoices WHERE sub_id IN (${rows.map(() => "?").join(",")}) ORDER BY COALESCE(issue_date, created_at) DESC`).bind(...rows.map((r) => r.id)).all()).results : [];
    return json({ subs: rows.map((s) => ({ ...subOut(s, names, today), invoices: invs.filter((i) => i.sub_id === s.id) })) });
  }
  if ((p === "/subs" && m === "POST") || ((mm = p.match(/^\/subs\/([\w-]+)$/)) && m === "PUT")) {
    const b = await body();
    const amount = b.cycle === "gratis" ? 0 : Math.abs(num(b.amount) || 0); const date = isoDate(b.charge_date) || "";
    if (!String(b.name || "").trim()) return fail("Escribe el nombre de la herramienta.");
    const ent = b.entity_id;
    if (!entOk(ent)) return fail("Elige la empresa.");
    const plats = (await env.DB.prepare("SELECT id, business_id FROM platforms").all()).results;
    const ids = [...new Set((Array.isArray(b.platform_ids) ? b.platform_ids : []).map(String))].filter((x) => plats.some((p) => p.id === x));
    if (b.cycle === "gratis") b.amount = 0;
    const v = [ent, (plats.find((p) => p.id === ids[0]) || {}).business_id || null, JSON.stringify(ids), String(b.name).trim().slice(0, 120), String(b.url || "").trim() || null, amount, (b.currency || "USD").toUpperCase().slice(0, 3), ["anual", "gratis"].includes(b.cycle) ? b.cycle : "mensual", b.cycle === "gratis" ? "" : date, isoDate(b.ended_on), b.card_id || null, b.use_kind === "mixto" ? "mixto" : "empresa", b.notes || null];
    if (mm) await env.DB.prepare("UPDATE subscriptions SET entity_id=?, business_id=?, platform_ids=?, name=?, url=?, amount=?, currency=?, cycle=?, charge_date=?, ended_on=?, card_id=?, use_kind=?, notes=? WHERE id = ?").bind(...v, mm[1]).run();
    else await env.DB.prepare("INSERT INTO subscriptions (entity_id, business_id, platform_ids, name, url, amount, currency, cycle, charge_date, ended_on, card_id, use_kind, notes, id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").bind(...v, uid(), now()).run();
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/subs\/([\w-]+)$/)) && m === "DELETE") {
    await env.DB.prepare("DELETE FROM subscriptions WHERE id = ?").bind(mm[1]).run();
    await env.DB.prepare("UPDATE bank_lines SET status = 'sin_soporte', match_kind = NULL, match_id = NULL, match_label = NULL, locked = 0 WHERE match_kind = 'suscripcion' AND match_id LIKE ?").bind(mm[1] + "@%").run();
    return json({ ok: true });
  }

  // Extractos del banco: lectura con IA (respaldo cuando el PDF no se puede leer en el navegador), guardado y conciliación
  if (p === "/bank/read" && m === "POST") {
    const b = await body();
    const x = await readBank(env, { text: b.text, image: b.image });
    const lines = (x.lines || []).map((l) => ({ posted_on: isoDate(l.date), description: String(l.description || (l.direction === "entra" ? "Depósito" : "Cargo")).replace(/\d{9,}/g, (d) => "•••• " + d.slice(-4)).slice(0, 200), amount: Math.abs(num(l.amount) || 0) * (l.direction === "entra" ? 1 : -1) })).filter((l) => l.posted_on && l.amount);
    return json({ period_end: x.period_end, lines });
  }
  if (p === "/bank/lines" && m === "POST") {
    const fd = await req.formData();
    const ent = String(fd.get("entity_id") || ""); const cardId = String(fd.get("card_id") || "") || null;
    if (!entOk(ent)) return fail("Elige la empresa.");
    if (cardId && !isOwner && entSpace(ent)) { const c = await env.DB.prepare("SELECT entity_id FROM cards WHERE id = ?").bind(cardId).first(); if (!c || (c.entity_id !== ent && !(await cardInMySpaces(cardId)))) return fail("No encontrado.", 404); }
    let lines; try { lines = JSON.parse(String(fd.get("lines") || "[]")); } catch { lines = []; }
    lines = lines.map((l) => ({ posted_on: isoDate(l.posted_on), description: String(l.description || "").replace(/\d{9,}/g, (d) => "•••• " + d.slice(-4)).trim().slice(0, 200), amount: Math.round((num(l.amount) || 0) * 100) / 100 })).filter((l) => l.posted_on && l.amount && l.description).slice(0, 3000);
    if (!lines.length) return fail("No hay movimientos para guardar.");
    let fileId = String(fd.get("file_id") || "") || null;
    const file = fd.get("file");
    if (!fileId && file && file.size) fileId = await storeFile(env, user, file, fd.get("original_size"));
    const lo = lines.reduce((a, l) => (l.posted_on < a ? l.posted_on : a), "9999"), hi = lines.reduce((a, l) => (l.posted_on > a ? l.posted_on : a), "0000");
    // Con cuenta: lo que ya está en esa cuenta (venga del banco conectado o de otro extracto) no se repite aunque la descripción cambie
    const existing = (cardId
      ? await env.DB.prepare("SELECT posted_on, amount, description FROM bank_lines WHERE card_id = ? AND posted_on BETWEEN ? AND ?").bind(cardId, shiftDate(lo, -4), shiftDate(hi, 4)).all()
      : await env.DB.prepare("SELECT posted_on, amount, description FROM bank_lines WHERE entity_id = ? AND card_id IS NULL AND posted_on BETWEEN ? AND ?").bind(ent, lo, hi).all()).results;
    const pool = existing.map((e) => ({ d: e.posted_on, a: Math.round(e.amount * 100), desc: e.description, used: false }));
    const dayDiff = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 864e5;
    const ins = []; let dup = 0;
    for (const l of lines) {
      const a100 = Math.round(l.amount * 100);
      const hit = pool.find((e) => !e.used && e.a === a100 && (cardId ? dayDiff(e.d, l.posted_on) <= 4 : e.d === l.posted_on && e.desc === l.description));
      if (hit) { hit.used = true; dup++; continue; }
      pool.push({ d: l.posted_on, a: a100, desc: l.description, used: true });
      ins.push(env.DB.prepare("INSERT INTO bank_lines (id, entity_id, card_id, file_id, posted_on, description, amount, created_at) VALUES (?,?,?,?,?,?,?,?)").bind(uid(), ent, cardId, fileId, l.posted_on, l.description, l.amount, now()));
    }
    for (let i = 0; i < ins.length; i += 80) await env.DB.batch(ins.slice(i, i + 80));
    if (ent === "personal" || String(ent).startsWith("sp:")) await categorizePersonal(env);
    // El archivo queda también como estado de cuenta del ciclo que le corresponde, si ese ciclo no tiene uno
    if (cardId && fileId) {
      const last = lines.reduce((a, l) => (l.posted_on > a ? l.posted_on : a), "0000");
      const cyc = await env.DB.prepare("SELECT id, file_id FROM card_cycles WHERE card_id = ? AND closing_date >= ? ORDER BY closing_date LIMIT 1").bind(cardId, last).first();
      if (cyc && !cyc.file_id) await env.DB.prepare("UPDATE card_cycles SET file_id = ? WHERE id = ?").bind(fileId, cyc.id).run();
    }
    const from = lines.reduce((a, l) => (l.posted_on < a ? l.posted_on : a), "9999"), to = lines.reduce((a, l) => (l.posted_on > a ? l.posted_on : a), "0000");
    await reconcile(env, ent, from, to);
    const st = await env.DB.prepare("SELECT SUM(status = 'conciliado') AS ok, SUM(status = 'sin_soporte') AS missing FROM bank_lines WHERE entity_id = ? AND COALESCE(card_id,'') = ? AND posted_on BETWEEN ? AND ?").bind(ent, cardId || "", from, to).first();
    return json({ added: ins.length, duplicates: dup, matched: st.ok || 0, missing: st.missing || 0 });
  }
  // Un estado de cuenta completo: archivo + sus movimientos + su ciclo (fecha de cierre y de pago). Sirve para cargar historiales viejos.
  if (p === "/bank/statement" && m === "POST") {
    const fd = await req.formData();
    const ent = String(fd.get("entity_id") || ""); const cardId = String(fd.get("card_id") || "");
    if (!entOk(ent) || !cardId) return fail("Elige la cuenta.");
    const card = await env.DB.prepare("SELECT * FROM cards WHERE id = ?").bind(cardId).first();
    if (!card) return fail("No encontrado.", 404);
    if (!isOwner && (entSpace(ent) || entSpace(card.entity_id)) && card.entity_id !== ent && !(await cardInMySpaces(cardId))) return fail("No encontrado.", 404);
    const closing = isoDate(fd.get("closing_date")); let due = isoDate(fd.get("due_date"));
    let lines; try { lines = JSON.parse(String(fd.get("lines") || "[]")); } catch { lines = []; }
    lines = lines.map((l) => ({ posted_on: isoDate(l.posted_on), description: String(l.description || "").replace(/\d{9,}/g, (d) => "•••• " + d.slice(-4)).trim().slice(0, 200), amount: Math.round((num(l.amount) || 0) * 100) / 100 })).filter((l) => l.posted_on && l.description && l.amount);
    if (!closing && !lines.length) return fail("No encontré la fecha del estado de cuenta ni movimientos.");
    const cycDate = closing || lines.reduce((a, l) => (l.posted_on > a ? l.posted_on : a), "0000");
    const debit = card.card_type === "debito";
    if (debit || !due) due = due || (debit ? cycDate : shiftDate(cycDate, 25));
    // Si ese ciclo ya tiene su archivo, no se vuelve a guardar el PDF
    const cyc0 = await env.DB.prepare("SELECT id, file_id FROM card_cycles WHERE card_id = ? AND closing_date = ?").bind(cardId, cycDate).first();
    let fileId = cyc0?.file_id || null; let storedNew = false;
    const file = fd.get("file");
    if (!fileId && file && file.size) { fileId = await storeFile(env, user, file, fd.get("original_size")); storedNew = true; }
    // "Volver a leer": se borran los movimientos que salieron de este mismo estado de cuenta (no los del banco conectado)
    if (fd.get("replace") === "1" && cyc0?.file_id) await env.DB.prepare("DELETE FROM bank_lines WHERE card_id = ? AND file_id = ? AND ext_id IS NULL AND COALESCE(status, '') NOT IN ('empresa', 'conciliado')").bind(cardId, cyc0.file_id).run();
    // Movimientos sin repetir lo que ya está en esa cuenta (del banco conectado o de otro extracto)
    let added = 0, dup = 0;
    if (lines.length) {
      const lo = lines.reduce((a, l) => (l.posted_on < a ? l.posted_on : a), "9999"), hi = lines.reduce((a, l) => (l.posted_on > a ? l.posted_on : a), "0000");
      // Solo se compara con lo del banco conectado y con este mismo archivo: los estados de cuenta no se traslapan entre sí
      const pool = (await env.DB.prepare("SELECT posted_on, amount FROM bank_lines WHERE card_id = ? AND posted_on BETWEEN ? AND ? AND (ext_id IS NOT NULL OR file_id = ?)").bind(cardId, shiftDate(lo, -4), shiftDate(hi, 4), fileId || "").all()).results.map((e) => ({ d: e.posted_on, a: Math.round(e.amount * 100), used: false }));
      const dd = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 864e5;
      const ins = [];
      for (const l of lines) {
        const a100 = Math.round(l.amount * 100);
        const hit = pool.find((e) => !e.used && e.a === a100 && dd(e.d, l.posted_on) <= 4);
        if (hit) { hit.used = true; dup++; continue; }
        pool.push({ d: l.posted_on, a: a100, used: true });
        ins.push(env.DB.prepare("INSERT INTO bank_lines (id, entity_id, card_id, file_id, posted_on, description, amount, created_at) VALUES (?,?,?,?,?,?,?,?)").bind(uid(), ent, cardId, fileId, l.posted_on, l.description, l.amount, now()));
      }
      for (let i = 0; i < ins.length; i += 80) await env.DB.batch(ins.slice(i, i + 80));
      added = ins.length;
    }
    // El ciclo del estado de cuenta (los vencidos se dan por pagados para no generar avisos viejos)
    const today = now().slice(0, 10); const bal = num(fd.get("balance"));
    await env.DB.prepare("INSERT OR IGNORE INTO card_cycles (id, card_id, closing_date, due_date, paid, created_at) VALUES (?,?,?,?,?,?)").bind(uid(), cardId, cycDate, due, debit || due < today ? 1 : 0, now()).run();
    await env.DB.prepare("UPDATE card_cycles SET file_id = COALESCE(file_id, ?), due_date = ?, amount = COALESCE(?, amount) WHERE card_id = ? AND closing_date = ?").bind(fileId, due, bal, cardId, cycDate).run();
    // Días de cierre y pago de la tarjeta: los del estado de cuenta más reciente
    const newest = await env.DB.prepare("SELECT MAX(closing_date) AS d FROM card_cycles WHERE card_id = ? AND file_id IS NOT NULL").bind(cardId).first();
    if (closing && newest?.d === cycDate) await env.DB.prepare("UPDATE cards SET closing_day = ?, due_day = ? WHERE id = ?").bind(Number(cycDate.slice(8, 10)), debit ? card.due_day : Number(due.slice(8, 10)), cardId).run();
    if (ent === "personal" || String(ent).startsWith("sp:")) await categorizePersonal(env);
    else if (lines.length) await reconcile(env, ent, lines.reduce((a, l) => (l.posted_on < a ? l.posted_on : a), "9999"), cycDate);
    return json({ ok: true, closing_date: cycDate, due_date: due, added, duplicates: dup, file: storedNew ? "nuevo" : fileId ? "ya estaba" : "sin archivo" });
  }
  if ((mm = p.match(/^\/bank\/lines\/([\w-]+)$/)) && m === "PUT") {
    const b = await body();
    const st = ["personal", "ignorado", "sin_soporte", "conciliado"].includes(b.status) ? b.status : null;
    if (!st) return fail("Estado no válido.");
    if (st === "sin_soporte") await env.DB.prepare("UPDATE bank_lines SET status = 'sin_soporte', match_kind = NULL, match_id = NULL, match_label = NULL, locked = 0 WHERE id = ?").bind(mm[1]).run();
    else if (st === "conciliado") {
      if (b.match_kind !== "factura" || !b.match_id) return fail("Elige la factura.");
      const i = await env.DB.prepare("SELECT i.invoice_number, COALESCE(s.name, i.supplier_name) AS supplier FROM invoices i LEFT JOIN suppliers s ON s.id = i.supplier_id WHERE i.id = ?").bind(b.match_id).first();
      if (!i) return fail("Factura no encontrada.", 404);
      await env.DB.prepare("UPDATE bank_lines SET status = 'conciliado', match_kind = 'factura', match_id = ?, match_label = ?, locked = 1 WHERE id = ?").bind(b.match_id, `Factura ${[i.supplier, i.invoice_number].filter(Boolean).join(" ")}`, mm[1]).run();
    } else await env.DB.prepare("UPDATE bank_lines SET status = ?, match_kind = NULL, match_id = NULL, match_label = ?, locked = 1 WHERE id = ?").bind(st, st === "personal" ? "Gasto personal (no es de la empresa)" : "Ignorado", mm[1]).run();
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/bank\/lines\/([\w-]+)$/)) && m === "DELETE") {
    await env.DB.prepare("DELETE FROM bank_lines WHERE id = ?").bind(mm[1]).run();
    return json({ ok: true });
  }

  // Liquidaciones de Amazon (reporte de liquidación o de transacciones de Seller Central)
  if (p === "/settlements" && m === "POST") {
    const fd = await req.formData();
    let d; try { d = JSON.parse(String(fd.get("data") || "{}")); } catch { d = {}; }
    const biz = await env.DB.prepare("SELECT id, entity_id, name FROM businesses WHERE id = ?").bind(String(fd.get("business_id") || "")).first();
    if (!biz || !biz.entity_id) return fail("Elige el negocio de Amazon (y asígnale una empresa).");
    const ps = isoDate(d.period_start), pe = isoDate(d.period_end);
    if (!pe || !d.ref) return fail("No reconocí el reporte. Sube el reporte de liquidación (archivo plano V2) o el de transacciones en CSV.");
    const over = await env.DB.prepare("SELECT ref, period_start, period_end FROM settlements WHERE business_id = ? AND period_end > ? AND COALESCE(period_start, period_end) < ? LIMIT 1").bind(biz.id, ps || pe, pe).first();
    if (over) return fail(`Ya subiste un reporte que cubre parte de esas fechas (${over.period_start || ""} a ${over.period_end}). Elimínalo primero para no contar las ventas dos veces.`);
    const dup = await env.DB.prepare("SELECT id FROM settlements WHERE business_id = ? AND ref = ?").bind(biz.id, String(d.ref)).first();
    if (dup) return fail("Ese reporte ya estaba subido.");
    const breakdown = {}; for (const [k, v] of Object.entries(d.breakdown || {})) { const n = num(v); if (n) breakdown[String(k).slice(0, 40)] = Math.round(n * 100) / 100; }
    const file = fd.get("file"); const fileId = file && file.size ? await storeFile(env, user, file, fd.get("original_size")) : null;
    // Cada depósito que Amazon hizo al banco queda como pago recibido (si no estaba ya registrado)
    const payoutIds = [];
    for (const t of (Array.isArray(d.transfers) ? d.transfers : []).slice(0, 60)) {
      const amt = Math.abs(num(t.amount) || 0), day = isoDate(t.date); if (!amt || !day) continue;
      const ex = await env.DB.prepare("SELECT id FROM payouts WHERE business_id = ? AND ABS(amount - ?) < 0.011 AND paid_on BETWEEN ? AND ?").bind(biz.id, amt, shiftDate(day, -5), shiftDate(day, 5)).first();
      if (ex) continue;
      const pid = uid(); payoutIds.push(pid);
      await env.DB.prepare("INSERT INTO payouts (id, business_id, lot_id, paid_on, amount, notes, created_at) VALUES (?,?,NULL,?,?,?,?)").bind(pid, biz.id, day, amt, `Depósito de la liquidación ${String(d.ref).slice(0, 60)}`, now()).run();
    }
    await env.DB.prepare("INSERT INTO settlements (id, entity_id, business_id, ref, kind, period_start, period_end, deposit_date, currency, total, breakdown, file_id, payout_ids, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .bind(uid(), biz.entity_id, biz.id, String(d.ref).slice(0, 80), d.kind === "transacciones" ? "transacciones" : "liquidacion", ps, pe, isoDate(d.deposit_date), (d.currency || "USD").toUpperCase().slice(0, 3), num(d.total), JSON.stringify(breakdown), fileId, JSON.stringify(payoutIds), now()).run();
    return json({ ok: true, payouts: payoutIds.length });
  }
  if ((mm = p.match(/^\/settlements\/([\w-]+)$/)) && m === "DELETE") {
    const s = await env.DB.prepare("SELECT file_id, payout_ids FROM settlements WHERE id = ?").bind(mm[1]).first();
    if (!s) return fail("No encontrado.", 404);
    for (const pid of JSON.parse(s.payout_ids || "[]")) await env.DB.prepare("DELETE FROM payouts WHERE id = ?").bind(pid).run();
    if (s.file_id) await removeFile(s.file_id);
    await env.DB.prepare("DELETE FROM settlements WHERE id = ?").bind(mm[1]).run();
    return json({ ok: true });
  }

  // ---------- espacio Personal (solo administrador; la guarda de arriba bloquea a los demás) ----------
  // Perfiles de finanzas: Mis finanzas solo el dueño; los demás perfiles, quien los tenga autorizados
  if (p.startsWith("/personal") && !canSpace(qSpace || "personal") && !/^\/personal\/(lines|accounts)\//.test(p)) return fail("No encontrado.", 404);
  if (p.startsWith("/personal") && writing && !canWriteSpace(qSpace || "personal") && (qSpace || !/^\/personal\/(lines|accounts)\//.test(p))) return fail("En este perfil solo tienes permiso para ver.", 403);
  // Bancos de una empresa: saldos, entradas y salidas por cuenta (solo administrador)
  if (p === "/banks" && m === "GET") {
    if (!isAdmin) return fail("No encontrado.", 404);
    const ent = url.searchParams.get("entity"); if (!["llc", "sas"].includes(ent)) return fail("Elige la empresa.");
    const yr = /^\d{4}$/.test(url.searchParams.get("year") || "") ? url.searchParams.get("year") : null;
    const month = /^\d{4}-\d{2}$/.test(url.searchParams.get("month") || "") ? url.searchParams.get("month") : now().slice(0, 7);
    const from = yr ? `${yr}-01-01` : month + "-01", to = yr ? `${yr}-12-31` : shiftDate(addMonthsClamp(month + "-01", 1, 1), -1);
    const scope = url.searchParams.get("scope");
    let accts = (await env.DB.prepare("SELECT * FROM cards WHERE active = 1 AND (entity_id = ? OR entity_id IS NULL OR entity_id = '') AND COALESCE(owner, 'empresa') != 'personal' ORDER BY card_type DESC, nickname").bind(ent).all()).results;
    if (scope === "resumen") accts = accts.filter((a) => !a.hide_summary);
    const ids = new Set(accts.map((a) => a.id));
    const lines = (await env.DB.prepare("SELECT * FROM bank_lines WHERE entity_id = ? AND posted_on BETWEEN ? AND ? AND status != 'ignorado' ORDER BY posted_on DESC").bind(ent, from, to).all()).results.filter((l) => !l.card_id || ids.has(l.card_id) || scope !== "resumen");
    const r2 = (v) => Math.round(v * 100) / 100;
    const KIND = { factura: "Facturas de proveedores", suscripcion: "Suscripciones", movimiento: "Movimientos registrados", impuesto: "Impuestos", pago_amazon: "Pagos de Amazon", pago_tarjeta: "Pagos de tarjeta" };
    const sum = (l) => { const o = { n: l.length, in: 0, out: 0, missing: 0, personal: 0 }; for (const x of l) { if (x.status === "personal") { o.personal++; continue; } if (x.amount > 0) o.in += x.amount; else o.out -= x.amount; if (x.status === "sin_soporte") o.missing++; } return { ...o, in: r2(o.in), out: r2(o.out), net: r2(o.in - o.out) }; };
    const byKind = {}; for (const x of lines) { if (x.status === "personal") continue; const k = x.status === "sin_soporte" ? "Sin soporte todavía" : KIND[x.match_kind] || (x.match_label || "Otros"); const side = x.amount > 0 ? "in" : "out"; byKind[k] = byKind[k] || { label: k, in: 0, out: 0, n: 0 }; byKind[k][side] += Math.abs(x.amount); byKind[k].n++; }
    const sMap = Object.fromEntries((await env.DB.prepare("SELECT key, value FROM settings WHERE key IN ('sfin_access', 'sfin_status')").all()).results.map((r) => [r.key, r.value]));
    return json({ entity: ent, month, year: yr, from, to, accounts: accts, total: sum(lines),
      per_account: accts.map((a) => ({ id: a.id, ...sum(lines.filter((l) => l.card_id === a.id)) })),
      by_kind: Object.values(byKind).map((k) => ({ ...k, in: r2(k.in), out: r2(k.out) })).sort((a, z) => z.in + z.out - a.in - a.out),
      recent: lines.slice(0, 10).map((l) => ({ id: l.id, posted_on: l.posted_on, description: l.description, amount: l.amount, status: l.status, match_label: l.match_label, card_id: l.card_id, pending: l.pending })),
      sfin: { connected: !!sMap.sfin_access, status: sMap.sfin_status ? JSON.parse(sMap.sfin_status) : null } });
  }
  // ---------- perfiles de finanzas ("personal" = Mis finanzas de Jonth; "sp:<id>" = otros perfiles) ----------
  const sid = qSpace || "personal";
  const spaceOk = (sid2) => (writing ? canWriteSpace : canSpace)(sid2);
  const lineOk = async (l) => !!l && (isOwner || (entSpace(l.entity_id) && spaceOk(entSpace(l.entity_id))) || (l.card_id && (await cardInMySpaces(l.card_id))));
  const cardOk = async (c) => !!c && (isOwner || (entSpace(c.entity_id) && spaceOk(entSpace(c.entity_id))) || (await cardInMySpaces(c.id)));
  // ---------- Clave de acceso de la Conexión bancaria ----------
  const pinCfg = async () => { const v = (await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(sfKey(sid, "conn_pin")).first())?.value; return v ? JSON.parse(v) : null; };
  const unlockKey = async () => `conn_unlock:${sid}:${await sha256(cookie(req, "sid") || "")}`;
  const connUnlocked = async () => {
    if (!(await pinCfg())) return true;
    const v = (await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(await unlockKey()).first())?.value;
    return !!v && Date.parse(v) > Date.now();
  };
  if (p === "/personal/sfin/pin") {
    const cfg = await pinCfg();
    if (m === "GET") return json({ set: !!cfg, unlocked: await connUnlocked() });
    if (m !== "POST") return fail("No encontrado.", 404);
    const b = await body(); const action = String(b.action || ""); const pin = String(b.pin || ""); const failKey = sfKey(sid, "conn_pin_fail");
    // Intentos: 5 fallos seguidos bloquean 15 minutos
    const checkPin = async (value) => {
      const f = JSON.parse((await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(failKey).first())?.value || "{}");
      if (f.until && Date.parse(f.until) > Date.now()) return { err: "Demasiados intentos. Espera unos minutos e inténtalo de nuevo.", status: 429 };
      const ok = cfg && (await pinHash(value, cfg.salt)) === cfg.hash;
      if (ok) { await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(failKey).run(); return { ok: true }; }
      const n = (f.until ? 0 : f.n || 0) + 1;
      await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind(failKey, JSON.stringify(n >= 5 ? { n: 0, until: new Date(Date.now() + 15 * 60000).toISOString() } : { n })).run();
      return { err: n >= 5 ? "Demasiados intentos. Espera 15 minutos." : "La clave no es correcta.", status: 403 };
    };
    const unlock = async () => env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind(await unlockKey(), new Date(Date.now() + 15 * 60000).toISOString()).run();
    if (action === "lock") { await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(await unlockKey()).run(); return json({ ok: true }); }
    if (action === "unlock") {
      if (!cfg) return json({ ok: true });
      const r = await checkPin(pin); if (!r.ok) return fail(r.err, r.status);
      await unlock(); return json({ ok: true });
    }
    // ¿Olvidaste la clave? Solo el dueño: se le manda un código a su correo y con él se quita la clave
    if (action === "reset_request" || action === "reset") {
      if (!isOwner) return fail("Solo el dueño puede recuperar la clave.", 403);
      const rk = sfKey(sid, "conn_pin_reset");
      const cur = JSON.parse((await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(rk).first())?.value || "null");
      if (action === "reset_request") {
        if (!cfg) return json({ ok: true });
        if (cur && Date.now() - (cur.sent || 0) < 60000) return fail("Ya se envió un código hace un momento. Revisa tu correo o espera un minuto.", 429);
        const code = String(Math.floor(100000 + Math.random() * 900000));
        await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind(rk, JSON.stringify({ hash: await sha256(sid + ":reset:" + code), exp: Date.now() + 10 * 60000, sent: Date.now(), n: 0 })).run();
        try {
          await sendMail(env, { to: ownerEmail(env), subject: `Código para recuperar la clave: ${code}`,
            text: `El código para quitar la clave de la Conexión bancaria es ${code}.\n\nVence en 10 minutos. Si no lo pediste tú, ignora este correo: tu clave sigue activa.`,
            html: `<div style="font-family:Arial,sans-serif;font-size:15px;color:#14232b"><p>El código para quitar la clave de la Conexión bancaria es:</p><p style="font-size:30px;font-weight:bold;letter-spacing:6px">${code}</p><p>Vence en 10 minutos. Si no lo pediste tú, ignora este correo: tu clave sigue activa.</p></div>`,
            devNote: `código ${code}` });
        } catch { await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(rk).run(); return fail("No se pudo enviar el código. Inténtalo en unos minutos.", 503); }
        return json({ ok: true });
      }
      if (!cfg) return json({ ok: true });
      if (!cur || cur.exp < Date.now()) return fail("El código venció. Pide uno nuevo.", 400);
      if (cur.n >= 5) { await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(rk).run(); return fail("Demasiados intentos. Pide un código nuevo.", 429); }
      if ((await sha256(sid + ":reset:" + String(b.code || "").trim())) !== cur.hash) { await env.DB.prepare("UPDATE settings SET value = ? WHERE key = ?").bind(JSON.stringify({ ...cur, n: (cur.n || 0) + 1 }), rk).run(); return fail("El código no es correcto.", 403); }
      await env.DB.batch([env.DB.prepare("DELETE FROM settings WHERE key IN (?, ?, ?)").bind(sfKey(sid, "conn_pin"), sfKey(sid, "conn_pin_fail"), rk), env.DB.prepare("DELETE FROM settings WHERE key LIKE ?").bind(`conn_unlock:${sid}:%`)]);
      return json({ ok: true });
    }
    if (!canWriteSpace(sid)) return fail("Solo quien administra este perfil puede cambiar la clave.", 403);
    if (action === "set") {
      if (cfg) { const r = await checkPin(String(b.current || "")); if (!r.ok) return fail(r.err.replace("La clave", "La clave actual"), r.status); }
      if (pin.length < 4 || pin.length > 32) return fail("La clave debe tener entre 4 y 32 caracteres.");
      const salt = randomHex(16);
      await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind(sfKey(sid, "conn_pin"), JSON.stringify({ salt, hash: await pinHash(pin, salt) })).run();
      await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(failKey).run();
      await unlock();
      return json({ ok: true });
    }
    if (action === "remove") {
      if (!cfg) return json({ ok: true });
      const r = await checkPin(String(b.current || pin)); if (!r.ok) return fail(r.err, r.status);
      await env.DB.batch([env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(sfKey(sid, "conn_pin")), env.DB.prepare("DELETE FROM settings WHERE key LIKE ?").bind(`conn_unlock:${sid}:%`)]);
      return json({ ok: true });
    }
    return fail("Acción no válida.");
  }
  // Con clave puesta, todo lo de la conexión bancaria (menos sincronizar) exige haberla introducido
  if (p.startsWith("/personal/sfin") && p !== "/personal/sfin/sync" && !(await connUnlocked())) return fail("La Conexión bancaria está protegida. Introduce tu clave.", 423);
  // Los movimientos (resumen completo con líneas) también quedan detrás de la clave
  if (p === "/personal/summary" && m === "GET" && url.searchParams.get("scope") !== "resumen" && !(await connUnlocked())) return fail("Los movimientos están protegidos. Introduce tu clave.", 423);
  if (p === "/personal/summary" && m === "GET") {
    await categorizePersonal(env);
    const space = await getSpace(env, sid); if (!space) return fail("No encontrado.", 404);
    const self = space.person, ent = spaceEnt(sid);
    const yr = /^\d{4}$/.test(url.searchParams.get("year") || "") ? url.searchParams.get("year") : null;
    const month = /^\d{4}-\d{2}$/.test(url.searchParams.get("month") || "") ? url.searchParams.get("month") : now().slice(0, 7);
    const from = yr ? `${yr}-01-01` : month + "-01", to = yr ? `${yr}-12-31` : shiftDate(addMonthsClamp(month + "-01", 1, 1), -1);
    const today = now().slice(0, 10);
    let accts = await spaceCards(env, sid);
    const allIds = accts.map((a) => a.id); const inIds = allIds.length ? `bl.card_id IN (${allIds.map(() => "?").join(",")})` : "0";
    const [lines, moves, subs, cycles, st] = await Promise.all([
      env.DB.prepare(`SELECT bl.*, c.nickname AS card, c.last4, c.issuer, c.currency AS cur FROM bank_lines bl LEFT JOIN cards c ON c.id = bl.card_id WHERE (bl.entity_id = ? OR ${inIds}) AND bl.posted_on BETWEEN ? AND ? AND bl.status NOT IN ('ignorado') ORDER BY bl.posted_on DESC, bl.created_at DESC`).bind(ent, ...allIds, from, to).all(),
      env.DB.prepare("SELECT * FROM money_moves WHERE entity_id = ? AND moved_on BETWEEN ? AND ? ORDER BY moved_on DESC").bind(ent, from, to).all(),
      env.DB.prepare("SELECT * FROM subscriptions WHERE entity_id = ?").bind(ent).all(),
      env.DB.prepare(`SELECT cc.*, c.nickname, c.last4, c.issuer FROM card_cycles cc JOIN cards c ON c.id = cc.card_id WHERE ${allIds.length ? `c.id IN (${allIds.map(() => "?").join(",")})` : "0"} AND c.card_type != 'debito' AND cc.paid = 0 AND cc.due_date BETWEEN ? AND ? ORDER BY cc.due_date`).bind(...allIds, shiftDate(today, -10), shiftDate(today, 40)).all(),
      env.DB.prepare("SELECT key, value FROM settings WHERE key IN (?, ?)").bind(sfKey(sid, "sfin_access"), sfKey(sid, "sfin_status")).all(),
    ]);
    // En el Resumen no aparecen las cuentas ocultas en este perfil (ni en totales ni en categorías)
    if (url.searchParams.get("scope") === "resumen") {
      const hidden = new Set(accts.filter((a) => a.hide_summary).map((a) => a.id));
      const allAccts = accts;
      accts = accts.filter((a) => !hidden.has(a.id));
      lines.results = lines.results.filter((l) => !hidden.has(l.card_id));
      // También se van los movimientos de otras cuentas que son pagos o cargos de una cuenta oculta (p. ej. "ACH DEBIT DISCOVER" en el banco)
      const GENERIC = new Set(["bank", "banco", "financial", "services", "service", "card", "visa", "mastercard", "signature", "platinum", "checking", "savings", "performance", "chrome", "personal", "business", "credit", "loan", "prestamo", "del", "carro", "the", "and", "usa", "na", "inc", "llc", "corp", "cash", "rewards", "account", "cuenta", "tarjeta"]);
      const norm = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");
      const words = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").split(/[^a-z0-9]+/).filter(Boolean);
      const brands = (a) => {
        const out = new Set();
        const iss = words(a.issuer); const core = iss.filter((w) => !GENERIC.has(w) || (w === "credit" && iss.includes("one")));
        if (core.length) out.add(core.join(""));
        for (const w of words(a.nickname)) if (w.length >= 5 && !GENERIC.has(w) && !/^\d+$/.test(w)) out.add(w);
        return [...out].filter((b) => b.length >= 4);
      };
      const visibleBrands = new Set(accts.flatMap(brands));
      const hiddenBrands = new Set(allAccts.filter((a) => hidden.has(a.id)).flatMap(brands).filter((b) => !visibleBrands.has(b)));
      // Pagos hechos desde otra cuenta que llevan el número de referencia de una cuenta oculta (p. ej. "*2448 PAYMENT CREDIT ONE BANK")
      const refs = allAccts.filter((a) => hidden.has(a.id) && a.pay_ref).map((a) => "*" + a.pay_ref);
      if (refs.length) lines.results = lines.results.filter((l) => !refs.some((r) => String(l.description || "").includes(r)));
      if (hiddenBrands.size) lines.results = lines.results.filter((l) => { const d = norm(l.description); for (const b of hiddenBrands) if (d.includes(b)) return false; return true; });
      cycles.results = cycles.results.filter((c) => !hidden.has(c.card_id));
    }
    const people = await peopleFor(env, sid);
    // Bolívares: los totales se llevan a dólares con la tasa BCV del día; cada cuenta muestra los dos saldos
    const needFx = accts.some((a) => a.currency === "VES") || moves.results.some((x) => x.currency === "VES");
    const fx = needFx ? await vesRate(env) : null;
    const toUsd = (v, cur) => (cur === "VES" ? (fx?.rate ? v / fx.rate : 0) : v);
    const companyIds = new Set(accts.filter((a) => a.company).map((a) => a.id));
    const acctOwner = Object.fromEntries(accts.map((a) => [a.id, a.company ? "starkum" : a.money_owner || (a.others_money ? "otro" : String(a.entity_id || "").startsWith("sp:") ? (a.entity_id === ent ? self : "otro") : "personal")]));
    const lineOwner = (l) => (l.status === "empresa" || companyIds.has(l.card_id) ? "starkum" : l.owner || acctOwner[l.card_id] || (String(l.entity_id || "").startsWith("sp:") ? self : "personal"));
    const all = [...lines.results.map((l) => { const ow = lineOwner(l); const cur = l.cur || "USD"; const company = companyIds.has(l.card_id); return { kind: "banco", id: l.id, date: l.posted_on, desc: l.description, amount: l.amount, cur, usd: toUsd(l.amount, cur), company, category: company ? "Empresa (Starkum)" : l.category || "Otros", card: l.card ? `${l.card} •••• ${l.last4}` : "", card_id: l.card_id, owner: ow, owner_default: acctOwner[l.card_id] || self, others: ow !== self, status: l.status, pending: l.pending }; }),
      ...moves.results.map((x) => { const a = x.kind === "ingreso" ? x.amount : -x.amount; const cur = x.currency || "USD"; return { kind: "manual", id: x.id, date: x.moved_on, desc: x.concept, amount: a, cur, usd: toUsd(a, cur), category: x.category || (x.kind === "ingreso" ? "Ingresos" : "Otros"), card: "", owner: self }; })];
    const r2 = (v) => Math.round(v * 100) / 100;
    const tally = (list) => { const byCat = {}; let income = 0, spend = 0;
      for (const x of list) { if (x.status === "empresa") continue;
        if (x.category === "Ingresos" && x.usd > 0) income += x.usd;
        else if (!NOT_SPENDING.includes(x.category)) { spend += -x.usd; byCat[x.category] = (byCat[x.category] || 0) - x.usd; } }
      return { income: r2(income), spend: r2(spend), by_category: Object.entries(byCat).map(([k, v]) => ({ category: k, total: r2(v) })).filter((c) => c.total > 0.004).sort((a, z) => z.total - a.total) }; };
    const mine = tally(all.filter((x) => x.owner === self)), general = tally(all);
    const balUsd = (a) => toUsd(Number(a.card_type === "debito" && a.available ? a.available : a.balance) || 0, a.currency);
    const byPerson = people.map((pp) => { const accs = accts.filter((a) => acctOwner[a.id] === pp.id); const l = all.filter((x) => x.owner === pp.id);
      return { ...pp, n: l.length, cash: r2(accs.reduce((s2, a) => s2 + balUsd(a), 0)), accounts: accs.map((a) => a.nickname), ...tally(l) }; });
    // Lo que pagaste por Starkum desde tus cuentas (las cuentas de la empresa no cuentan aquí)
    const starkum = all.filter((x) => x.owner === "starkum" && !x.company); const toStarkum = r2(starkum.reduce((s2, x) => s2 - x.usd, 0));
    // Quién movió dinero en cada cuenta y cuánto se deben entre personas (histórico, en dólares)
    const ownersIn = (l) => { const g = {}; for (const x of l) { const k = x.owner; g[k] = g[k] || { owner: k, n: 0, in: 0, out: 0 }; g[k].n++; if (x.amount > 0) g[k].in += x.amount; else g[k].out -= x.amount; }
      return Object.values(g).map((o) => ({ ...o, in: r2(o.in), out: r2(o.out), net: r2(o.in - o.out) })).sort((a, z) => z.n - a.n); };
    const visIds = accts.map((a) => a.id);
    const hist = visIds.length ? (await env.DB.prepare(`SELECT bl.amount, bl.owner, bl.status, bl.card_id, bl.entity_id, c.currency AS cur FROM bank_lines bl LEFT JOIN cards c ON c.id = bl.card_id WHERE bl.status != 'ignorado' AND bl.card_id IN (${visIds.map(() => "?").join(",")})`).bind(...visIds).all()).results : [];
    const pairs = {};
    for (const l of hist) { const who = lineOwner(l), acc = acctOwner[l.card_id] || self; if (who === acc || acc === "otro" || who === "otro") continue;
      // monto > 0: entró dinero de "who" a la cuenta de "acc" → acc le debe a who. monto < 0: who gastó dinero de acc → who le debe a acc.
      const [a1, b1] = [acc, who].sort(); const k = a1 + "|" + b1; const sign = acc === a1 ? 1 : -1;
      pairs[k] = pairs[k] || { a: a1, b: b1, owes: 0, n: 0 }; pairs[k].owes += sign * toUsd(l.amount, l.cur || "USD"); pairs[k].n++; }
    const between = Object.values(pairs).filter((x) => Math.abs(x.owes) > 0.004).map((x) => x.owes > 0 ? { debtor: x.a, creditor: x.b, amount: r2(x.owes), n: x.n } : { debtor: x.b, creditor: x.a, amount: r2(-x.owes), n: x.n });
    const perAccount = accts.map((a) => { const l = all.filter((x) => x.card_id === a.id); const t = tally(l);
      return { id: a.id, nickname: a.nickname, issuer: a.issuer, last4: a.last4, card_type: a.card_type, company: !!a.company, currency: a.currency || "USD", shared: !!a.shared, others_money: !!a.others_money, balance: a.balance, available: a.available, balance_at: a.balance_at, balance_usd: a.currency === "VES" ? r2(balUsd(a)) : null, n: l.length, owners: ownersIn(l.filter((x) => x.kind === "banco")), in_total: r2(l.filter((x) => x.amount > 0).reduce((s2, x) => s2 + x.amount, 0)), out_total: r2(l.filter((x) => x.amount < 0).reduce((s2, x) => s2 - x.amount, 0)), ...t, money_owner: acctOwner[a.id] }; });
    const sMap = Object.fromEntries(st.results.map((r) => [r.key.split(":")[0], r.value]));
    const byCat = mine.by_category;
    return json({ space: { id: sid, name: space.name, person: self, starkum: sid === "personal" }, month, year: yr, from, to, fx,
      accounts: accts.map((a) => ({ ...a, money_owner: acctOwner[a.id], balance_usd: a.currency === "VES" ? r2(balUsd(a)) : null })), per_account: perAccount, general, people, by_person: byPerson, between, starkum: { n: starkum.length, total: toStarkum },
      items: all.sort((a, z) => z.date.localeCompare(a.date)).slice(0, yr ? 3000 : 600), by_category: byCat,
      income: mine.income, spend: mine.spend, due: cycles.results, sub_charges: subs.results.flatMap((x) => subCharges(x, from, to).map((d) => ({ date: d, name: x.name, amount: x.amount, currency: x.currency }))),
      categories: PCATS.filter((c) => sid === "personal" || c !== "Empresa (Starkum)"), sfin: { connected: !!sMap.sfin_access, vault: !!(await vaultKey(env)), status: sMap.sfin_status ? JSON.parse(sMap.sfin_status) : null } });
  }
  if ((mm = p.match(/^\/personal\/lines\/([\w-]+)$/)) && m === "PUT") {
    const b = await body();
    if (!PCATS.includes(b.category)) return fail("Categoría no válida.");
    const l = await env.DB.prepare("SELECT id, description, entity_id, card_id FROM bank_lines WHERE id = ? AND (entity_id = 'personal' OR entity_id LIKE 'sp:%')").bind(mm[1]).first();
    if (!(await lineOk(l))) return fail("Movimiento no encontrado.", 404);
    await env.DB.prepare("UPDATE bank_lines SET category = ?, cat_manual = 1 WHERE id = ?").bind(b.category, mm[1]).run();
    let same = 0;
    if (b.learn) {
      const key = merchantKey(l.description);
      if (key) {
        // El dueño enseña la regla para todo; los demás solo la aplican en lo que pueden ver
        if (isOwner) await env.DB.prepare("INSERT INTO p_rules (id, pattern, category, created_at) VALUES (?,?,?,?) ON CONFLICT(pattern) DO UPDATE SET category = excluded.category").bind(uid(), key, b.category, now()).run();
        const cand = (await env.DB.prepare("SELECT id, description, entity_id, card_id FROM bank_lines WHERE (entity_id = 'personal' OR entity_id LIKE 'sp:%') AND id != ? AND cat_manual = 0").bind(mm[1]).all()).results.filter((x) => merchantKey(x.description) === key);
        const others = []; for (const o of cand) if (await lineOk(o)) others.push(o);
        for (let i = 0; i < others.length; i += 80) await env.DB.batch(others.slice(i, i + 80).map((o) => env.DB.prepare("UPDATE bank_lines SET category = ? WHERE id = ?").bind(b.category, o.id)));
        same = others.length;
      }
    }
    return json({ ok: true, same });
  }
  // Un gasto personal que en realidad fue de la empresa: queda como gasto de la empresa pagado por el dueño (solo en Mis finanzas)
  if ((mm = p.match(/^\/personal\/lines\/([\w-]+)\/company$/)) && m === "POST") {
    if (!isOwner) return fail("Solo el dueño puede pasar movimientos a la empresa.", 403);
    const b = await body();
    if (!["llc", "sas"].includes(b.entity_id)) return fail("Elige la empresa.");
    const l = await env.DB.prepare("SELECT * FROM bank_lines WHERE id = ? AND entity_id = 'personal'").bind(mm[1]).first();
    if (!l) return fail("Movimiento no encontrado.", 404);
    const out = l.amount < 0; const moveId = uid();
    await env.DB.prepare("INSERT INTO money_moves (id, entity_id, kind, moved_on, amount, currency, concept, category, notes, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .bind(moveId, b.entity_id, out ? "gasto" : "ingreso", l.posted_on, Math.abs(l.amount), "USD", l.description.slice(0, 200), b.category || (out ? "Otros gastos" : "Otros ingresos"), out ? "Pagado con una cuenta personal: el contador lo registra como aporte del dueño." : "Recibido en una cuenta personal.", user.email, now()).run();
    await env.DB.prepare("UPDATE bank_lines SET category = 'Empresa (Starkum)', status = 'empresa', locked = 1, owner = 'starkum', match_kind = 'p_company', match_id = ?, match_label = ? WHERE id = ?").bind(moveId, "Registrado en " + (b.entity_id === "llc" ? "Starkum Holdings LLC" : "Starkum Group SAS"), mm[1]).run();
    return json({ ok: true });
  }
  // De quién es un movimiento: personal (Jonth), Dayana, Bryan… (Starkum va por /company)
  if ((mm = p.match(/^\/personal\/lines\/([\w-]+)\/owner$/)) && m === "PUT") {
    const b = await body(); const ids = await allPeopleIds(env);
    if (!ids.includes(b.owner)) return fail("Persona no válida.");
    const l = await env.DB.prepare("SELECT bl.*, c.money_owner, c.others_money, c.entity_id AS card_ent FROM bank_lines bl LEFT JOIN cards c ON c.id = bl.card_id WHERE bl.id = ? AND (bl.entity_id = 'personal' OR bl.entity_id LIKE 'sp:%')").bind(mm[1]).first();
    if (!(await lineOk(l))) return fail("Movimiento no encontrado.", 404);
    if (l.status === "empresa" && !isOwner) return fail("Este movimiento está registrado en la empresa; solo el dueño puede cambiarlo.", 403);
    const q = [];
    // Si estaba pasado a la empresa, se deshace: se borra el registro que se creó en la empresa
    if (l.status === "empresa") {
      if (l.match_kind === "p_company" && l.match_id) q.push(env.DB.prepare("DELETE FROM money_moves WHERE id = ?").bind(l.match_id));
      else q.push(env.DB.prepare("DELETE FROM money_moves WHERE id = (SELECT id FROM money_moves WHERE entity_id IN ('llc','sas') AND moved_on = ? AND amount = ? AND concept = ? AND notes LIKE '%cuenta personal%' LIMIT 1)").bind(l.posted_on, Math.abs(l.amount), l.description.slice(0, 200)));
      q.push(env.DB.prepare("UPDATE bank_lines SET status = 'sin_soporte', locked = 0, match_kind = NULL, match_id = NULL, match_label = NULL, category = NULL, cat_manual = 0 WHERE id = ?").bind(mm[1]));
    }
    const sp = String(l.card_ent || l.entity_id || "").startsWith("sp:") ? await getSpace(env, String(l.card_ent || l.entity_id).slice(3)) : null;
    const def = l.money_owner || (sp ? sp.person : "personal");
    q.push(env.DB.prepare("UPDATE bank_lines SET owner = ? WHERE id = ?").bind(b.owner === def ? null : b.owner, mm[1]));
    await env.DB.batch(q);
    return json({ ok: true, undone: l.status === "empresa" });
  }
  if (p === "/personal/people" && m === "GET") { const sp = await getSpace(env, sid); return json({ people: await peopleFor(env, sid), self: sp?.person || "personal" }); }
  // De quién es el dinero de una cuenta (lo que entra y sale de ella se asigna a esa persona por defecto)
  if ((mm = p.match(/^\/personal\/accounts\/([\w-]+)\/(owner|visible|others|balance|payref|dupe)$/)) && m === "PUT") {
    const c = await env.DB.prepare("SELECT * FROM cards WHERE id = ?").bind(mm[1]).first();
    if (!(await cardOk(c))) return fail("No encontrado.", 404);
    const b = await body();
    if (mm[2] === "owner") {
      if (!(await allPeopleIds(env)).includes(b.owner)) return fail("Persona no válida.");
      await env.DB.prepare("UPDATE cards SET money_owner = ?, others_money = ? WHERE id = ?").bind(b.owner, b.owner === "personal" ? 0 : 1, mm[1]).run();
    } else if (mm[2] === "visible") {
      // Ocultar es de cada perfil: en Mis finanzas y en las cuentas propias del perfil se guarda en la cuenta; en las compartidas, en el perfil
      const sharedHere = sid !== "personal" && c.entity_id !== "sp:" + sid;
      if (sharedHere) await env.DB.prepare("UPDATE space_cards SET hidden = ? WHERE space_id = ? AND card_id = ?").bind(b.show ? 0 : 1, sid, mm[1]).run();
      else await env.DB.prepare("UPDATE cards SET hide_summary = ? WHERE id = ?").bind(b.show ? 0 : 1, mm[1]).run();
    } else if (mm[2] === "payref") {
      const ref = String(b.ref || "").replace(/\D/g, "").slice(0, 8) || null;
      await env.DB.prepare("UPDATE cards SET pay_ref = ? WHERE id = ?").bind(ref, mm[1]).run();
    } else if (mm[2] === "dupe") {
      const of = b.of ? String(b.of) : null;
      if (of && (of === mm[1] || !(await env.DB.prepare("SELECT id FROM cards WHERE id = ?").bind(of).first()))) return fail("Tarjeta no válida.");
      await env.DB.prepare("UPDATE cards SET feed_dupe_of = ? WHERE id = ?").bind(of, mm[1]).run();
      if (of) await env.DB.prepare("UPDATE bank_lines SET status = 'ignorado' WHERE card_id = ? AND status != 'ignorado' AND ext_id LIKE 'sfin:%' AND EXISTS (SELECT 1 FROM bank_lines v WHERE v.card_id = ? AND v.posted_on = bank_lines.posted_on AND ABS(v.amount - bank_lines.amount) < 0.005 AND v.description = bank_lines.description)").bind(mm[1], of).run();
    } else if (mm[2] === "others") {
      await env.DB.prepare("UPDATE cards SET others_money = ?, money_owner = ? WHERE id = ?").bind(b.others ? 1 : 0, b.others ? null : "personal", mm[1]).run();
    } else {
      // Con conexión bancaria: corregir a mano deja el saldo fijo hasta que se vuelva al del banco
      if (c.sfin_id && b.auto) { await env.DB.prepare("UPDATE cards SET balance_manual = 0 WHERE id = ?").bind(mm[1]).run(); return json({ ok: true }); }
      await env.DB.prepare("UPDATE cards SET balance = ?, available = NULL, balance_at = ?, balance_manual = ? WHERE id = ?").bind(num(b.balance), now(), c.sfin_id ? 1 : 0, mm[1]).run();
    }
    return json({ ok: true });
  }
  // Perfiles: el dueño los crea y decide qué cuentas suyas se comparten en cada uno
  if (p === "/spaces" && m === "GET") {
    const list = (await listSpaces(env)).filter((x) => canSpace(x.id));
    const shared = isOwner ? (await env.DB.prepare("SELECT space_id, card_id FROM space_cards").all()).results : [];
    return json({ spaces: [...(canSpace("personal") ? [{ id: "personal", name: "Mis finanzas", person: "personal" }] : []), ...list.map((x) => ({ ...x, cards: shared.filter((r) => r.space_id === x.id).map((r) => r.card_id) }))] });
  }
  if (p === "/spaces" && m === "POST") {
    if (!isOwner) return fail("Solo el dueño puede crear perfiles.", 403);
    const b = await body(); const name = String(b.person_name || "").trim().slice(0, 40);
    if (!name) return fail("Escribe el nombre de la persona.");
    const slug = name.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || uid().slice(0, 8);
    if (slug === "personal" || (await getSpace(env, slug))) return fail("Ya existe un perfil para esa persona.");
    const people = await getPeople(env);
    const q = [env.DB.prepare("INSERT INTO spaces (id, name, person, created_at) VALUES (?,?,?,?)").bind(slug, String(b.name || "Finanzas " + name).trim().slice(0, 60), slug, now())];
    if (!people.some((x) => x.id === slug)) q.push(env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('p_people', ?)").bind(JSON.stringify([...people, { id: slug, name }])));
    for (const cid of Array.isArray(b.cards) ? b.cards : []) q.push(env.DB.prepare("INSERT OR IGNORE INTO space_cards (space_id, card_id, hidden) VALUES (?,?,0)").bind(slug, String(cid)));
    await env.DB.batch(q);
    return json({ ok: true, id: slug });
  }
  if ((mm = p.match(/^\/spaces\/([\w-]+)\/share$/)) && m === "PUT") {
    if (!isOwner) return fail("Solo el dueño decide qué cuentas se comparten.", 403);
    const b = await body(); if (!(await getSpace(env, mm[1])) || mm[1] === "personal") return fail("No encontrado.", 404);
    if (b.on) await env.DB.prepare("INSERT OR IGNORE INTO space_cards (space_id, card_id, hidden) VALUES (?,?,0)").bind(mm[1], String(b.card_id)).run();
    else await env.DB.prepare("DELETE FROM space_cards WHERE space_id = ? AND card_id = ?").bind(mm[1], String(b.card_id)).run();
    return json({ ok: true });
  }
  if (p === "/fx/ves" && m === "GET") return json({ fx: await vesRate(env) });
  // ---------- SimpleFIN (cada perfil con su propia conexión) ----------
  if (p === "/personal/sfin/connect" && m === "POST") {
    const b = await body();
    if (!(await vaultKey(env))) return fail("Primero agrega la clave VAULT_KEY en Cloudflare (los pasos están en esta página).");
    const token = String(b.setup_token || "").trim();
    let access;
    if (env.DEV === "1" && token === "PRUEBA") access = "mock";
    else {
      let claim; try { claim = atob(token); } catch { return fail("El código no es válido. Cópialo completo desde SimpleFIN."); }
      if (!sfinHostOk(claim)) return fail("El código no es de SimpleFIN.");
      const r = await fetch(claim, { method: "POST", headers: { "content-length": "0" } });
      if (!r.ok) return fail(r.status === 403 ? "Ese código ya se usó o venció. Crea uno nuevo en SimpleFIN." : "SimpleFIN no aceptó el código (" + r.status + ").");
      access = (await r.text()).trim();
      if (!sfinHostOk(access)) return fail("SimpleFIN devolvió una respuesta inesperada.");
    }
    await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind(sfKey(sid, "sfin_access"), await sealSecret(env, access)).run();
    return json({ ok: true });
  }
  if (p === "/personal/sfin/accounts" && m === "GET") {
    const data = await sfinGet(env, "/accounts?balances-only=1", sid).catch((e) => ({ error: e.message }));
    if (data.error) return fail(data.error, 502);
    const list = data.accounts || []; const ids = list.map((a) => a.id);
    const cards = ids.length ? (await env.DB.prepare(`SELECT id, nickname, last4, entity_id, sfin_id, card_type, hide_summary FROM cards WHERE sfin_id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all()).results : [];
    // Las cuentas asignadas con esta conexión que ya no aparecen en SimpleFIN
    const mineEnt = sid === "personal" ? null : "sp:" + sid;
    const linked = (await env.DB.prepare("SELECT id, nickname, last4, entity_id, sfin_id, card_type, hide_summary FROM cards WHERE sfin_id IS NOT NULL").all()).results.filter((c) => (mineEnt ? c.entity_id === mineEnt : !String(c.entity_id || "").startsWith("sp:")));
    if (sid !== "personal") for (const c of cards) { if (c.entity_id !== mineEnt) { const sh = await env.DB.prepare("SELECT hidden FROM space_cards WHERE space_id = ? AND card_id = ?").bind(sid, c.id).first(); c.hide_summary = sh ? sh.hidden : c.hide_summary; } }
    const seenRaw = (await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(sfKey(sid, "sfin_seen")).first())?.value;
    const seen = seenRaw ? JSON.parse(seenRaw) : null;
    const isNew = (id) => !!seen && !seen.includes(id);
    const missing = linked.filter((c) => !ids.includes(c.sfin_id));
    const out = { accounts: list.map((a) => ({ id: a.id, name: a.name, org: a.org?.name || a.org?.domain || "", currency: a.currency, balance: num(a.balance), available: num(a["available-balance"]), balance_date: a["balance-date"] ? new Date(a["balance-date"] * 1000).toISOString() : null, card: cards.find((c) => c.sfin_id === a.id) || null, is_new: isNew(a.id) })), missing, errors: data.errors || [], checked_at: now() };
    if (!seen || url.searchParams.get("check") === "1") {
      out.check = { added: list.filter((a) => isNew(a.id)).map((a) => a.name), removed: missing.map((c) => `${c.nickname} •••• ${c.last4}`), total: list.length };
      await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind(sfKey(sid, "sfin_seen"), JSON.stringify(ids)).run();
    }
    return json(out);
  }
  if (p === "/personal/sfin/map" && m === "POST") {
    const b = await body();
    if (!b.sfin_id) return fail("Falta la cuenta.");
    // Solo se pueden asignar cuentas que traiga la conexión de este perfil
    const acc2 = await sfinGet(env, "/accounts?balances-only=1", sid).catch(() => null);
    if (!acc2 || !(acc2.accounts || []).some((a) => a.id === b.sfin_id)) return fail("Esa cuenta no está en la conexión de este perfil.");
    if (b.card_id) { const c = await env.DB.prepare("SELECT * FROM cards WHERE id = ?").bind(b.card_id).first(); if (!(await cardOk(c))) return fail("No encontrado.", 404); }
    if (b.purge && isOwner) await env.DB.prepare("DELETE FROM bank_lines WHERE ext_id LIKE ?").bind(`sfin:${b.sfin_id}:%`).run();
    await env.DB.prepare("UPDATE cards SET sfin_id = NULL WHERE sfin_id = ?").bind(b.sfin_id).run();
    let cardId = b.card_id || null;
    if (!cardId && b.create) {
      const c = b.create; const last4 = String(c.last4 || "").replace(/\D/g, "").slice(-4) || "0000";
      // En otro perfil, la cuenta nueva queda en ese perfil (nunca en las empresas)
      const entId = sid !== "personal" ? "sp:" + sid : ["llc", "sas", "personal"].includes(c.entity_id) ? c.entity_id : "personal";
      if (["llc", "sas"].includes(entId) && !isOwner && !isAdmin) return fail("No encontrado.", 404);
      const sp = sid !== "personal" ? await getSpace(env, sid) : null;
      cardId = uid();
      await env.DB.prepare("INSERT INTO cards (id, nickname, issuer, last4, owner, entity_id, card_type, others_money, money_owner, currency, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)").bind(cardId, String(c.nickname || "Cuenta").slice(0, 60), c.issuer || null, last4, ["llc", "sas"].includes(entId) ? "empresa" : "personal", entId, ["credito", "prestamo"].includes(c.card_type) ? c.card_type : "debito", c.others ? 1 : 0, sp ? sp.person : null, ["VES", "COP"].includes(c.currency) ? c.currency : "USD", now()).run();
    }
    if (cardId) await env.DB.prepare("UPDATE cards SET sfin_id = ? WHERE id = ?").bind(b.sfin_id, cardId).run();
    return json({ ok: true, card_id: cardId });
  }
  if (p === "/personal/sfin/sync" && m === "POST") {
    const st = (await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(sfKey(sid, "sfin_status")).first())?.value;
    const last = st ? JSON.parse(st).last_sync : null;
    if (last && Date.now() - Date.parse(last) < 10 * 60000 && env.DEV !== "1") return fail("Ya se sincronizó hace menos de 10 minutos. SimpleFIN limita las consultas por día.");
    const b = await body().catch(() => ({}));
    const first = !st;
    try { return json(await sfinSync(env, first ? 90 : 30, isoDate(b?.from), sid)); } catch (e) { return fail(e.message, 502); }
  }
  if (p === "/personal/sfin" && m === "DELETE") {
    const linked = sid === "personal" ? env.DB.prepare("UPDATE cards SET sfin_id = NULL WHERE COALESCE(entity_id, '') NOT LIKE 'sp:%'") : env.DB.prepare("UPDATE cards SET sfin_id = NULL WHERE entity_id = ?").bind("sp:" + sid);
    await env.DB.batch([env.DB.prepare("DELETE FROM settings WHERE key IN (?, ?, ?)").bind(sfKey(sid, "sfin_access"), sfKey(sid, "sfin_status"), sfKey(sid, "sfin_seen")), linked]);
    return json({ ok: true });
  }

  // Paquete para el contador: todo lo de la empresa en un período
  if (p === "/accounting" && m === "GET") {
    const ent = url.searchParams.get("entity"); const from = isoDate(url.searchParams.get("from")); const to = isoDate(url.searchParams.get("to"));
    if (!ent || !from || !to) return fail("Elige la empresa y el período.");
    const [entity, invs, pays, tax, docs, moves, cdocs] = await Promise.all([
      env.DB.prepare("SELECT * FROM entities WHERE id = ?").bind(ent).first(),
      env.DB.prepare(`SELECT i.id, i.kind, i.sub_id, i.invoice_number, i.po_number, i.issue_date, i.due_date, i.currency, i.subtotal, i.tax, i.shipping, i.discount, i.total, i.payment_status, i.payment_method, i.status, i.items, i.card_last4,
          COALESCE(s.name, i.supplier_name) AS supplier, s.tax_id AS supplier_tax_id, b.name AS business, c.nickname AS card, c.card_type, c.network, c.last4, c.issuer, l.name AS lot, f.id AS file_id, f.filename, f.size
        FROM invoices i JOIN businesses b ON b.id = i.business_id LEFT JOIN suppliers s ON s.id = i.supplier_id LEFT JOIN cards c ON c.id = i.card_id LEFT JOIN lots l ON l.id = i.lot_id LEFT JOIN files f ON f.id = i.file_id
        WHERE b.entity_id = ? AND COALESCE(i.issue_date, substr(i.created_at,1,10)) BETWEEN ? AND ? ORDER BY COALESCE(i.issue_date, i.created_at)`).bind(ent, from, to).all(),
      env.DB.prepare("SELECT p.*, b.name AS business, l.name AS lot FROM payouts p JOIN businesses b ON b.id = p.business_id LEFT JOIN lots l ON l.id = p.lot_id WHERE b.entity_id = ? AND p.paid_on BETWEEN ? AND ? ORDER BY p.paid_on").bind(ent, from, to).all(),
      env.DB.prepare("SELECT tp.*, o.name AS obligation, o.agency, f1.filename AS return_filename, f2.filename AS payment_filename FROM tax_periods tp JOIN tax_obligations o ON o.id = tp.obligation_id LEFT JOIN files f1 ON f1.id = tp.return_file_id LEFT JOIN files f2 ON f2.id = tp.payment_file_id WHERE o.entity_id = ? AND tp.period_end >= ? AND tp.period_start <= ? ORDER BY tp.period_start").bind(ent, from, to).all(),
      env.DB.prepare("SELECT cc.*, c.nickname, c.last4, c.card_type, c.issuer, f.filename, f.size FROM card_cycles cc JOIN cards c ON c.id = cc.card_id JOIN files f ON f.id = cc.file_id WHERE (c.entity_id IS NULL OR c.entity_id = '' OR c.entity_id = ?) AND cc.closing_date BETWEEN ? AND ? ORDER BY cc.closing_date").bind(ent, from, to).all(),
      env.DB.prepare("SELECT mv.*, c.nickname AS card, c.last4, b.name AS business, f.filename FROM money_moves mv LEFT JOIN cards c ON c.id = mv.card_id LEFT JOIN businesses b ON b.id = mv.business_id LEFT JOIN files f ON f.id = mv.file_id WHERE mv.entity_id = ? AND mv.moved_on BETWEEN ? AND ? ORDER BY mv.moved_on").bind(ent, from, to).all(),
      env.DB.prepare("SELECT d.id, d.folder, d.title, d.issued_on, d.created_at, d.file_id, f.filename FROM company_docs d JOIN files f ON f.id = d.file_id WHERE d.entity_id = ? AND d.folder IN ('Bancarios','Fiscales','Impuestos por año') AND COALESCE(d.issued_on, substr(d.created_at,1,10)) BETWEEN ? AND ? AND d.version = (SELECT MAX(version) FROM company_docs x WHERE x.group_id = d.group_id) ORDER BY d.folder, d.issued_on").bind(ent, from, to).all(),
    ]);
    if (!entity) return fail("Empresa no encontrada.", 404);
    const stmtFiles = new Set(docs.results.map((x) => x.file_id));
    cdocs.results = cdocs.results.filter((x) => !stmtFiles.has(x.file_id));
    await reconcile(env, ent, from, to);
    const [subs, bank, setts] = await Promise.all([
      env.DB.prepare("SELECT s.*, c.nickname AS card, c.last4 FROM subscriptions s LEFT JOIN cards c ON c.id = s.card_id WHERE s.entity_id = ?").bind(ent).all(),
      env.DB.prepare("SELECT bl.*, c.nickname AS card, c.last4, c.card_type, c.issuer, f.filename FROM bank_lines bl LEFT JOIN cards c ON c.id = bl.card_id LEFT JOIN files f ON f.id = bl.file_id WHERE bl.entity_id = ? AND bl.posted_on BETWEEN ? AND ? ORDER BY bl.posted_on, bl.created_at").bind(ent, from, to).all(),
      env.DB.prepare("SELECT st.*, b.name AS business, f.filename FROM settlements st JOIN businesses b ON b.id = st.business_id LEFT JOIN files f ON f.id = st.file_id WHERE st.entity_id = ? AND st.period_end BETWEEN ? AND ? ORDER BY st.period_end").bind(ent, from, to).all(),
    ]);
    const matched = new Map(bank.results.filter((l) => l.match_kind === "suscripcion").map((l) => [l.match_id, l]));
    const bn = await platNames(env);
    const subCh = subs.results.flatMap((s) => subCharges(s, from, to).map((d) => ({ sub_id: s.id, date: d, name: s.name, business: subOut(s, bn, from).platforms_label, amount: s.amount, currency: s.currency, cycle: s.cycle, use_kind: s.use_kind, card: s.card ? `${s.card} •••• ${s.last4}` : "", url: s.url, bank: matched.get(s.id + "@" + d) || null,
      invoice: (invs.results.filter((i) => i.sub_id === s.id && i.issue_date && dayDiff(i.issue_date, d) <= (s.cycle === "anual" ? 45 : 20)).sort((a, z) => dayDiff(a.issue_date, d) - dayDiff(z.issue_date, d))[0]) || null }))).sort((a, z) => a.date.localeCompare(z.date));
    return json({ entity: { id: entity.id, name: entity.name }, from, to, invoices: invs.results.map((i) => ({ ...i, items: JSON.parse(i.items || "[]") })), payouts: pays.results, tax: tax.results, statements: docs.results, moves: moves.results, docs: cdocs.results,
      sub_charges: subCh, bank: bank.results, settlements: setts.results.map((x) => ({ ...x, breakdown: JSON.parse(x.breakdown || "{}") })) });
  }

  // Lotes y pagos de Amazon
  if (p === "/lots" && m === "GET") {
    const biz = url.searchParams.get("business") || "amazon";
    const [lots, invs, pays] = await Promise.all([
      env.DB.prepare("SELECT * FROM lots WHERE business_id = ? ORDER BY created_at DESC").bind(biz).all(),
      env.DB.prepare("SELECT i.id, i.lot_id, i.invoice_number, i.title, i.issue_date, i.total, i.currency, i.items, i.card_id, s.name AS supplier, c.nickname AS card_name, c.last4 FROM invoices i LEFT JOIN suppliers s ON s.id = i.supplier_id LEFT JOIN cards c ON c.id = i.card_id WHERE i.business_id = ? AND i.lot_id IS NOT NULL").bind(biz).all(),
      env.DB.prepare("SELECT * FROM payouts WHERE business_id = ? ORDER BY paid_on DESC").bind(biz).all(),
    ]);
    const out = lots.results.map((l) => {
      const inv = invs.results.filter((i) => i.lot_id === l.id).map((i) => ({ ...i, units: JSON.parse(i.items || "[]").reduce((a, x) => a + (Number(x.qty) || 0), 0), items: undefined }));
      const pay = pays.results.filter((x) => x.lot_id === l.id);
      return { ...l, dates: JSON.parse(l.dates || "{}"), invoices: inv, payouts: pay, invested: inv.reduce((a, i) => a + (Number(i.total) || 0), 0), recovered: pay.reduce((a, x) => a + x.amount, 0), units: inv.reduce((a, i) => a + i.units, 0) };
    });
    return json({ lots: out, unassigned_payouts: pays.results.filter((x) => !x.lot_id), stages: LOT_STAGES });
  }
  if (p === "/lots" && m === "POST") {
    const b = await body(); const id = uid();
    const n = (await env.DB.prepare("SELECT COUNT(*) AS n FROM lots WHERE business_id = ?").bind(b.business_id || "amazon").first()).n + 1;
    const d = isoDate(b.date) || new Date().toISOString().slice(0, 10);
    await env.DB.prepare("INSERT INTO lots (id, business_id, name, stage, dates, notes, created_at) VALUES (?,?,?,'comprado',?,?,?)").bind(id, b.business_id || "amazon", String(b.name || "").trim() || `Lote ${n} · ${d}`, JSON.stringify({ comprado: d }), b.notes || null, now()).run();
    return json({ id });
  }
  if ((mm = p.match(/^\/lots\/([\w-]+)$/)) && m === "PUT") {
    const b = await body();
    const l = await env.DB.prepare("SELECT * FROM lots WHERE id = ?").bind(mm[1]).first(); if (!l) return fail("Lote no encontrado.", 404);
    const dates = JSON.parse(l.dates || "{}");
    if (b.stage && LOT_STAGES.includes(b.stage)) { dates[b.stage] = isoDate(b.date) || new Date().toISOString().slice(0, 10); for (const s of LOT_STAGES.slice(LOT_STAGES.indexOf(b.stage) + 1)) delete dates[s]; }
    await env.DB.prepare("UPDATE lots SET name = ?, stage = ?, dates = ?, shipment_id = ?, notes = ? WHERE id = ?").bind(b.name ?? l.name, b.stage && LOT_STAGES.includes(b.stage) ? b.stage : l.stage, JSON.stringify(dates), b.shipment_id ?? l.shipment_id, b.notes ?? l.notes, mm[1]).run();
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/lots\/([\w-]+)$/)) && m === "DELETE") {
    await env.DB.batch([env.DB.prepare("UPDATE invoices SET lot_id = NULL WHERE lot_id = ?").bind(mm[1]), env.DB.prepare("UPDATE payouts SET lot_id = NULL WHERE lot_id = ?").bind(mm[1]), env.DB.prepare("DELETE FROM lots WHERE id = ?").bind(mm[1])]);
    return json({ ok: true });
  }
  if (p === "/payouts" && m === "POST") {
    const b = await body(); const amount = num(b.amount);
    if (!amount || !isoDate(b.paid_on)) return fail("Escribe la fecha y el monto del pago de Amazon.");
    await env.DB.prepare("INSERT INTO payouts (id, business_id, lot_id, paid_on, amount, notes, created_at) VALUES (?,?,?,?,?,?,?)").bind(uid(), b.business_id || "amazon", b.lot_id || null, isoDate(b.paid_on), amount, b.notes || null, now()).run();
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/payouts\/([\w-]+)$/)) && m === "DELETE") { await env.DB.prepare("DELETE FROM payouts WHERE id = ?").bind(mm[1]).run(); return json({ ok: true }); }

  // Ícono de cada herramienta (se descarga una vez y se guarda)
  if (p === "/icon" && m === "GET") {
    const d = String(url.searchParams.get("d") || "").toLowerCase();
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) return new Response("", { status: 400 });
    const key = "icons/" + d + ".png";
    let obj = await env.FILES.get(key);
    if (!obj) {
      const r = await fetch(`https://www.google.com/s2/favicons?domain=${d}&sz=128`);
      if (!r.ok) return new Response("", { status: 404 });
      const buf = await r.arrayBuffer();
      await env.FILES.put(key, buf, { httpMetadata: { contentType: r.headers.get("content-type") || "image/png" } });
      return new Response(buf, { headers: { "content-type": r.headers.get("content-type") || "image/png", "cache-control": "private, max-age=604800" } });
    }
    return new Response(obj.body, { headers: { "content-type": obj.httpMetadata?.contentType || "image/png", "cache-control": "private, max-age=604800" } });
  }

  // Casos de Amazon: paquetes de soportes con número de caso y fecha límite
  if (p === "/cases" && m === "GET") {
    const biz = url.searchParams.get("business") || "amazon";
    const rows = (await env.DB.prepare("SELECT * FROM amazon_cases WHERE business_id = ? ORDER BY CASE status WHEN 'abierto' THEN 0 WHEN 'enviado' THEN 1 ELSE 2 END, COALESCE(due_date, '9999') , created_at DESC").bind(biz).all()).results;
    return json({ cases: rows.map((c) => ({ ...c, invoice_ids: JSON.parse(c.invoice_ids || "[]"), doc_ids: JSON.parse(c.doc_ids || "[]") })) });
  }
  if ((mm = p.match(/^\/cases\/([\w-]+)$/)) && m === "GET") {
    const c = await env.DB.prepare("SELECT * FROM amazon_cases WHERE id = ?").bind(mm[1]).first();
    if (!c) return fail("Caso no encontrado.", 404);
    const ids = JSON.parse(c.invoice_ids || "[]");
    const invoices = [];
    for (const id of ids) {
      const inv = await env.DB.prepare("SELECT i.*, s.name AS supplier, cd.nickname AS card_name, cd.last4 FROM invoices i LEFT JOIN suppliers s ON s.id = i.supplier_id LEFT JOIN cards cd ON cd.id = i.card_id WHERE i.id = ?").bind(id).first();
      if (!inv) continue;
      const checks = await invoiceChecks(env, inv);
      const proof = inv.card_id && inv.issue_date ? await env.DB.prepare("SELECT closing_date FROM card_cycles WHERE card_id = ? AND closing_date >= ? AND file_id IS NOT NULL ORDER BY closing_date LIMIT 1").bind(inv.card_id, inv.issue_date).first() : null;
      invoices.push({ id: inv.id, supplier: inv.supplier || inv.supplier_name, invoice_number: inv.invoice_number, title: inv.title, issue_date: inv.issue_date, total: inv.total, currency: inv.currency, kind: inv.kind, status: inv.status, card: inv.card_id ? `${inv.card_name} •••• ${inv.last4}` : inv.card_last4 ? `•••• ${inv.card_last4} (no registrada)` : null, proof: !!proof, checks });
    }
    return json({ case: { ...c, invoice_ids: ids, doc_ids: JSON.parse(c.doc_ids || "[]") }, invoices });
  }
  if ((p === "/cases" && m === "POST") || ((mm = p.match(/^\/cases\/([\w-]+)$/)) && m === "PUT")) {
    const b = await body();
    const st = ["abierto", "enviado", "resuelto", "rechazado"].includes(b.status) ? b.status : null;
    if (m === "POST") {
      if (!String(b.title || "").trim()) return fail("Describe qué pide Amazon.");
      const id = uid();
      await env.DB.prepare("INSERT INTO amazon_cases (id, business_id, title, case_number, kind, due_date, notes, invoice_ids, doc_ids, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .bind(id, b.business_id || "amazon", b.title.trim(), b.case_number || null, b.kind || null, isoDate(b.due_date), b.notes || null, JSON.stringify(b.invoice_ids || []), JSON.stringify(b.doc_ids || []), now()).run();
      return json({ id });
    }
    const c = await env.DB.prepare("SELECT * FROM amazon_cases WHERE id = ?").bind(mm[1]).first(); if (!c) return fail("Caso no encontrado.", 404);
    const v = (k, d) => (b[k] !== undefined ? b[k] : d);
    await env.DB.prepare("UPDATE amazon_cases SET title = ?, case_number = ?, kind = ?, due_date = ?, notes = ?, invoice_ids = ?, doc_ids = ?, status = ?, sent_at = ?, sent_to = ? WHERE id = ?")
      .bind(v("title", c.title), v("case_number", c.case_number), v("kind", c.kind), b.due_date !== undefined ? isoDate(b.due_date) : c.due_date, v("notes", c.notes),
        b.invoice_ids ? JSON.stringify(b.invoice_ids) : c.invoice_ids, b.doc_ids ? JSON.stringify(b.doc_ids) : c.doc_ids, st || c.status, b.sent_at !== undefined ? b.sent_at : c.sent_at, v("sent_to", c.sent_to), mm[1]).run();
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/cases\/([\w-]+)$/)) && m === "DELETE") { await env.DB.prepare("DELETE FROM amazon_cases WHERE id = ?").bind(mm[1]).run(); return json({ ok: true }); }

  // Accesos directos a herramientas externas (RevSeller, Keepa, Seller Central…)
  if (p === "/tools" && m === "GET") {
    const biz = url.searchParams.get("business");
    const b = await env.DB.prepare("SELECT id, kind FROM businesses WHERE id = ?").bind(biz).first();
    if (!b) return fail("Negocio no encontrado.", 404);
    const seeded = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind("tools_seeded_" + biz).first();
    if (!seeded) {
      const preset = b.kind === "reventa" ? [
        ["Seller Central", "https://sellercentral.amazon.com/", "Tu cuenta de vendedor: inventario, envíos FBA, pagos y salud de la cuenta."],
        ["RevSeller", "https://www.revseller.com/", "Extensión de Chrome: ganancia, ROI, ventas estimadas y restricciones en cada ficha de Amazon."],
        ["Keepa", "https://keepa.com/", "Historial de precios, rango de ventas y vendedores de cada ASIN."],
        ["App Amazon Seller", "https://sell.amazon.com/tools/seller-app", "Escanear en tienda: si puedes vender el producto y quién tiene la Buy Box."],
      ] : [];
      const st = preset.map((t, i) => env.DB.prepare("INSERT INTO tool_links (id, business_id, name, url, description, sort, created_at) VALUES (?,?,?,?,?,?,?)").bind(uid(), biz, t[0], t[1], t[2], i, now()));
      st.push(env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind("tools_seeded_" + biz, now()));
      await env.DB.batch(st);
    }
    return json({ tools: (await env.DB.prepare("SELECT * FROM tool_links WHERE business_id = ? ORDER BY sort, name").bind(biz).all()).results });
  }
  if ((p === "/tools" && m === "POST") || ((mm = p.match(/^\/tools\/([\w-]+)$/)) && m === "PUT")) {
    const b = await body();
    let link = String(b.url || "").trim(); if (link && !/^https?:\/\//i.test(link)) link = "https://" + link;
    if (!String(b.name || "").trim() || !/^https?:\/\/[^\s]+\.[^\s]+/i.test(link)) return fail("Escribe el nombre y un enlace válido.");
    if (m === "POST") await env.DB.prepare("INSERT INTO tool_links (id, business_id, name, url, description, sort, created_at) VALUES (?,?,?,?,?,?,?)").bind(uid(), b.business_id, b.name.trim(), link, b.description || null, 100, now()).run();
    else await env.DB.prepare("UPDATE tool_links SET name = ?, url = ?, description = ? WHERE id = ?").bind(b.name.trim(), link, b.description || null, mm[1]).run();
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/tools\/([\w-]+)$/)) && m === "DELETE") { await env.DB.prepare("DELETE FROM tool_links WHERE id = ?").bind(mm[1]).run(); return json({ ok: true }); }

  // Importación desde el Cerebro Amazon (solo administrador)
  if (p === "/cerebro/import" && m === "POST") {
    const b = await body();
    return json(await importCerebro(env, b, b.business_id || "amazon"));
  }

  // Hoja de escaneo
  if (p === "/scan" && m === "GET") {
    const biz = url.searchParams.get("business") || "amazon";
    const [items, logs, guide] = await Promise.all([
      env.DB.prepare("SELECT * FROM scan_items WHERE business_id = ? AND active = 1 ORDER BY sort, name").bind(biz).all(),
      env.DB.prepare("SELECT * FROM scan_logs WHERE business_id = ? ORDER BY created_at DESC LIMIT 200").bind(biz).all(),
      env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind("scan_guide_" + biz).first(),
    ]);
    const g = guide ? JSON.parse(guide.value) : null;
    return json({ items: items.results, logs: logs.results.map((l) => ({ ...l, reasons: JSON.parse(l.reasons || "[]") })), guide: g?.guide || null, updated: g?.updated || null });
  }
  if (p === "/scan/logs" && m === "POST") {
    const fd = await req.formData();
    const g = (k) => { const v = fd.get(k); return v == null || v === "" ? null : String(v); };
    const biz = g("business_id") || "amazon";
    const item = g("item_id") ? await env.DB.prepare("SELECT * FROM scan_items WHERE id = ?").bind(g("item_id")).first() : null;
    const file = fd.get("photo");
    const fileId = file && file.size ? await storeFile(env, user, file, fd.get("original_size")) : null;
    const r = { can_sell: g("can_sell"), amazon_sells: g("amazon_sells"), buybox: g("buybox"), buybox_price: num(g("buybox_price")), drops: g("drops"), hazmat: g("hazmat"), size_ok: g("size_ok"), shelf_price: num(g("shelf_price")), weight: num(g("weight")) };
    const v = scanVerdict(item, r);
    const id = uid();
    await env.DB.prepare("INSERT INTO scan_logs (id, business_id, item_id, name, code, store, can_sell, amazon_sells, buybox, buybox_price, drops, hazmat, size_ok, shelf_price, limit_price, verdict, reasons, notes, file_id, user_email, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .bind(id, biz, item?.id || null, item?.name || g("name") || "Producto sin ficha", g("code") || item?.code || null, g("store"), r.can_sell, r.amazon_sells, r.buybox, r.buybox_price, r.drops, r.hazmat, r.size_ok, r.shelf_price, v.limit, v.verdict, JSON.stringify(v.reasons), g("notes"), fileId, user.email, now()).run();
    return json({ id, ...v });
  }
  if ((mm = p.match(/^\/scan\/logs\/([\w-]+)$/)) && m === "DELETE") {
    const l = await env.DB.prepare("SELECT file_id FROM scan_logs WHERE id = ?").bind(mm[1]).first();
    if (l?.file_id) await removeFile(l.file_id);
    await env.DB.prepare("DELETE FROM scan_logs WHERE id = ?").bind(mm[1]).run();
    return json({ ok: true });
  }
  if (p === "/scan/items" && m === "POST" || (mm = p.match(/^\/scan\/items\/([\w-]+)$/)) && m === "PUT") {
    const b = await body();
    if (!String(b.name || "").trim()) return fail("Escribe el nombre del producto.");
    const vals = [b.name, b.code || null, b.stores || null, num(b.ceiling), num(b.ceiling_app), b.ceiling_note || null, num(b.max_units), b.risk || null, SCAN_LISTS.includes(b.list) ? b.list : "prioritario", b.purpose || null];
    if (m === "POST") await env.DB.prepare("INSERT INTO scan_items (id, business_id, name, code, stores, ceiling, ceiling_app, ceiling_note, max_units, risk, list, purpose, source, sort, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'manual',500,?)").bind(uid(), b.business_id || "amazon", ...vals, now()).run();
    else await env.DB.prepare("UPDATE scan_items SET name = ?, code = ?, stores = ?, ceiling = ?, ceiling_app = ?, ceiling_note = ?, max_units = ?, risk = ?, list = ?, purpose = ?, source = 'manual', updated_at = ? WHERE id = ?").bind(...vals, now(), mm[1]).run();
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/scan\/items\/([\w-]+)$/)) && m === "DELETE") {
    await env.DB.prepare("UPDATE scan_items SET active = 0 WHERE id = ?").bind(mm[1]).run();
    return json({ ok: true });
  }

  // Facturas
  if (p === "/invoices/tree") {
    const biz = url.searchParams.get("business"); const ent = url.searchParams.get("entity"); const sup = url.searchParams.get("supplier");
    const scope = ent ? "business_id IN (SELECT id FROM businesses WHERE entity_id = ?)" : "business_id = ?";
    const rows = (await env.DB.prepare(`SELECT COALESCE(issue_date, substr(created_at,1,10)) AS d, COUNT(*) AS n FROM invoices WHERE ${scope} ${sup ? "AND supplier_id = ?" : ""} GROUP BY d ORDER BY d DESC`).bind(...(sup ? [ent || biz, sup] : [ent || biz])).all()).results;
    return json({ days: rows });
  }
  if (p === "/invoices" && m === "GET") {
    const sp = url.searchParams; const where = [sp.get("entity") ? "i.business_id IN (SELECT id FROM businesses WHERE entity_id = ?)" : "i.business_id = ?"]; const args = [sp.get("entity") || sp.get("business")];
    if (sp.get("supplier")) { where.push("i.supplier_id = ?"); args.push(sp.get("supplier")); }
    const prefix = [sp.get("year"), sp.get("month"), sp.get("day")].filter(Boolean).join("-");
    if (prefix) { where.push("COALESCE(i.issue_date, substr(i.created_at,1,10)) LIKE ?"); args.push(prefix + "%"); }
    const rows = (await env.DB.prepare(`SELECT i.*, s.name AS supplier, b.name AS business, f.filename, f.mime, f.size FROM invoices i LEFT JOIN suppliers s ON s.id = i.supplier_id LEFT JOIN businesses b ON b.id = i.business_id LEFT JOIN files f ON f.id = i.file_id WHERE ${where.join(" AND ")} ORDER BY COALESCE(i.issue_date, i.created_at) DESC LIMIT 500`).bind(...args).all()).results;
    return json({ invoices: rows });
  }
  if (p === "/invoices" && m === "POST") {
    const fd = await req.formData();
    const business = fd.get("business_id");
    if (!(await env.DB.prepare("SELECT id FROM businesses WHERE id = ?").bind(business).first())) return fail("Negocio no válido.");
    const fileId = await storeFile(env, user, fd.get("file"), fd.get("original_size"));
    const id = uid();
    await env.DB.prepare("INSERT INTO invoices (id, business_id, supplier_id, file_id, kind, title, issue_date, status, card_id, lot_id, sub_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
      .bind(id, business, fd.get("supplier_id") || null, fileId, fd.get("kind") || "factura", fd.get("title") || null, isoDate(fd.get("issue_date")), "por_revisar", fd.get("card_id") || null, fd.get("lot_id") || null, fd.get("sub_id") || null, now()).run();
    return json({ id, file_id: fileId });
  }
  if ((mm = p.match(/^\/invoices\/([\w-]+)$/)) && m === "GET") {
    const inv = await env.DB.prepare("SELECT i.*, s.name AS supplier, f.filename, f.mime, f.size, f.original_size FROM invoices i LEFT JOIN suppliers s ON s.id = i.supplier_id LEFT JOIN files f ON f.id = i.file_id WHERE i.id = ?").bind(mm[1]).first();
    if (!inv) return fail("Factura no encontrada.", 404);
    return json({ invoice: { ...inv, items: JSON.parse(inv.items || "[]"), platforms: JSON.parse(inv.platforms || "[]"), confidence: JSON.parse(inv.confidence || "{}") }, checks: await invoiceChecks(env, inv), claude: !!env.ANTHROPIC_API_KEY });
  }
  if ((mm = p.match(/^\/invoices\/([\w-]+)\/extract$/)) && m === "POST") {
    const b = await body();
    const inv = await env.DB.prepare("SELECT * FROM invoices WHERE id = ?").bind(mm[1]).first();
    if (!inv) return fail("Factura no encontrada.", 404);
    if (b.image && b.image.length > 6_000_000) return fail("La imagen para leer es demasiado grande.");
    let raw;
    try { raw = b.engine === "claude" ? await extractClaude(env, b) : await extractWorkersAI(env, b); }
    catch (e) { return fail(e.message || "No se pudo leer la factura.", 502); }
    const x = cleanExtraction(raw);
    if (!x) return fail("No se pudieron leer datos de esta imagen. Llénala a mano o prueba releer.", 422);
    await env.DB.prepare("UPDATE invoices SET extracted = ?, read_by = ? WHERE id = ?").bind(JSON.stringify(x), b.engine === "claude" ? "claude" : "workers-ai", mm[1]).run();
    let supplier = null;
    if (!inv.supplier_id && x.supplier_name) {
      supplier = await findOrCreateSupplier(env, inv, x);
      if (supplier) await env.DB.prepare("UPDATE invoices SET supplier_id = ? WHERE id = ?").bind(supplier.id, mm[1]).run();
    }
    let card = null;
    if (x.payment_last4) {
      await env.DB.prepare("UPDATE invoices SET card_last4 = ? WHERE id = ?").bind(x.payment_last4, mm[1]).run();
      const c = await env.DB.prepare("SELECT id, nickname, network, last4 FROM cards WHERE last4 = ? AND active = 1").bind(x.payment_last4).all();
      if (c.results.length === 1) {
        card = c.results[0];
        if (!inv.card_id) await env.DB.prepare("UPDATE invoices SET card_id = ? WHERE id = ?").bind(card.id, mm[1]).run();
        else if (inv.card_id !== card.id) card = { ...card, mismatch: true };
      } else card = { last4: x.payment_last4, unknown: c.results.length === 0, ambiguous: c.results.length > 1 };
    }
    return json({ extracted: x, supplier, card });
  }
  const invFields = ["card_id", "lot_id", "supplier_id", "kind", "title", "invoice_number", "po_number", "issue_date", "due_date", "currency", "subtotal", "tax", "shipping", "discount", "total", "payment_status", "payment_method", "supplier_name", "supplier_address", "supplier_tax_id", "supplier_phone", "supplier_email", "supplier_website", "buyer_name", "buyer_address"];
  if ((mm = p.match(/^\/invoices\/([\w-]+)$/)) && m === "PUT") {
    if (!isAdmin) {
      const cur = await env.DB.prepare("SELECT status FROM invoices WHERE id = ?").bind(mm[1]).first();
      if (cur && cur.status === "confirmada") return fail("Solo el administrador puede editar facturas ya confirmadas.", 403);
    }
    const b = await body();
    const defaults = { kind: "factura", currency: "USD", payment_status: "pendiente" };
    const vals = invFields.map((f) => ["subtotal", "tax", "shipping", "discount", "total"].includes(f) ? num(b[f]) : ["issue_date", "due_date"].includes(f) ? isoDate(b[f]) : (b[f] ?? null) || defaults[f] || null);
    await env.DB.prepare(`UPDATE invoices SET ${invFields.map((f) => f + " = ?").join(", ")}, items = ?, platforms = ?, confidence = ?, status = ? WHERE id = ?`)
      .bind(...vals, JSON.stringify(b.items || []), JSON.stringify(b.platforms || []), JSON.stringify(b.confidence || {}), b.confirm ? "confirmada" : "por_revisar", mm[1]).run();
    let inv = await env.DB.prepare("SELECT * FROM invoices WHERE id = ?").bind(mm[1]).first();
    let supplierCreated = false;
    if (b.confirm && !inv.supplier_id && inv.supplier_name) {
      const sup = await findOrCreateSupplier(env, inv, null);
      if (sup) { await env.DB.prepare("UPDATE invoices SET supplier_id = ? WHERE id = ?").bind(sup.id, inv.id).run(); inv = { ...inv, supplier_id: sup.id }; supplierCreated = sup.created; }
    } else if (b.confirm && inv.supplier_id) {
      await env.DB.prepare("UPDATE suppliers SET email = COALESCE(NULLIF(email,''), ?), phone = COALESCE(NULLIF(phone,''), ?), website = COALESCE(NULLIF(website,''), ?), address = COALESCE(NULLIF(address,''), ?), tax_id = COALESCE(NULLIF(tax_id,''), ?) WHERE id = ?")
        .bind(inv.supplier_email, inv.supplier_phone, inv.supplier_website, inv.supplier_address, inv.supplier_tax_id, inv.supplier_id).run();
    }
    let subFilled = false;
    if (isAdmin && b.confirm && inv.sub_id && num(inv.total) > 0) {
      const sub = await env.DB.prepare("SELECT * FROM subscriptions WHERE id = ?").bind(inv.sub_id).first();
      if (sub && sub.cycle !== "gratis" && (!(sub.amount > 0) || !sub.charge_date)) {
        await env.DB.prepare("UPDATE subscriptions SET amount = ?, currency = ?, charge_date = COALESCE(NULLIF(charge_date,''), ?), card_id = COALESCE(card_id, ?) WHERE id = ?").bind(num(inv.total), inv.currency || "USD", inv.issue_date || "", inv.card_id || null, sub.id).run();
        subFilled = true;
      }
    }
    return json({ ok: true, checks: await invoiceChecks(env, inv), supplier_id: inv.supplier_id, supplier_created: supplierCreated, sub_filled: subFilled });
  }

  // Eliminar (solo administrador)
  async function removeFile(fileId) {
    if (!fileId) return;
    const f = await env.DB.prepare("SELECT r2_key FROM files WHERE id = ?").bind(fileId).first();
    if (f) { await env.FILES.delete(f.r2_key); await env.DB.prepare("DELETE FROM files WHERE id = ?").bind(fileId).run(); }
  }
  if ((mm = p.match(/^\/invoices\/([\w-]+)$/)) && m === "DELETE") {
    if (!isAdmin) return fail("Solo el administrador puede eliminar facturas.", 403);
    const inv = await env.DB.prepare("SELECT * FROM invoices WHERE id = ?").bind(mm[1]).first();
    if (!inv) return fail("Factura no encontrada.", 404);
    await removeFile(inv.file_id);
    await env.DB.prepare("DELETE FROM invoices WHERE id = ?").bind(inv.id).run();
    return json({ ok: true, business_id: inv.business_id, supplier_id: inv.supplier_id });
  }
  if ((mm = p.match(/^\/suppliers\/([\w-]+)$/)) && m === "DELETE") {
    if (!isAdmin) return fail("Solo el administrador puede eliminar proveedores.", 403);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM invoices WHERE supplier_id = ?").bind(mm[1]).first();
    await env.DB.batch([
      env.DB.prepare("UPDATE invoices SET supplier_id = NULL WHERE supplier_id = ?").bind(mm[1]),
      env.DB.prepare("DELETE FROM suppliers WHERE id = ?").bind(mm[1]),
      env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('backfill_suppliers_v1', ?)").bind(now()),
    ]);
    return json({ ok: true, invoices_kept: n.n });
  }
  if ((mm = p.match(/^\/docs\/([\w-]+)$/)) && m === "DELETE") {
    if (!isAdmin) return fail("Solo el administrador puede eliminar documentos.", 403);
    const d = await env.DB.prepare("SELECT group_id FROM company_docs WHERE id = ?").bind(mm[1]).first();
    if (!d) return fail("Documento no encontrado.", 404);
    const all = (await env.DB.prepare("SELECT id, file_id FROM company_docs WHERE group_id = ?").bind(d.group_id).all()).results;
    await env.DB.prepare("DELETE FROM company_docs WHERE group_id = ?").bind(d.group_id).run();
    for (const v of all) if (v.file_id) { await env.DB.prepare("UPDATE card_cycles SET file_id = NULL WHERE file_id = ?").bind(v.file_id).run(); await removeFile(v.file_id); }
    return json({ ok: true, versions: all.length });
  }

  // Herramientas (registros simples por negocio, p. ej. envíos FBA)
  if (p === "/records" && m === "GET") {
    const rows = (await env.DB.prepare("SELECT * FROM records WHERE business_id = ? AND tool = ? ORDER BY created_at DESC LIMIT 300").bind(url.searchParams.get("business"), url.searchParams.get("tool")).all()).results;
    return json({ records: rows.map((r) => ({ ...r, data: JSON.parse(r.data || "{}") })) });
  }
  if (p === "/records" && m === "POST") {
    const b = await body();
    await env.DB.prepare("INSERT INTO records (id, business_id, tool, data, created_at) VALUES (?,?,?,?,?)").bind(uid(), b.business_id, b.tool, JSON.stringify(b.data || {}), now()).run();
    return json({ ok: true });
  }

  // Búsqueda
  if (p === "/search") {
    const q = "%" + String(url.searchParams.get("q") || "").trim() + "%";
    if (q.length < 4) return json({ invoices: [], docs: [], suppliers: [] });
    const [inv, docs, sups] = await Promise.all([
      env.DB.prepare("SELECT i.id, i.business_id, i.invoice_number, i.title, i.issue_date, i.total, i.currency, s.name AS supplier, b.name AS business FROM invoices i LEFT JOIN suppliers s ON s.id = i.supplier_id JOIN businesses b ON b.id = i.business_id WHERE i.invoice_number LIKE ?1 OR i.title LIKE ?1 OR i.supplier_name LIKE ?1 OR s.name LIKE ?1 OR i.items LIKE ?1 OR i.po_number LIKE ?1 OR CAST(i.total AS TEXT) LIKE ?1 ORDER BY i.issue_date DESC LIMIT 25").bind(q).all(),
      env.DB.prepare("SELECT id, entity_id, title, folder, expires_on FROM company_docs WHERE title LIKE ?1 OR notes LIKE ?1 ORDER BY title LIMIT 15").bind(q).all(),
      env.DB.prepare("SELECT id, business_id, name, kind FROM suppliers WHERE name LIKE ?1 OR brands LIKE ?1 OR contact_name LIKE ?1 LIMIT 15").bind(q).all(),
    ]);
    return json({ invoices: inv.results, docs: docs.results, suppliers: sups.results });
  }

  // Envío por correo
  if (p === "/recipients" && m === "GET") return json({ recipients: (await env.DB.prepare("SELECT * FROM recipients ORDER BY created_at").all()).results });
  if (p === "/recipients" && m === "POST") {
    if (!isAdmin) return fail("Solo el administrador puede autorizar correos.", 403);
    const b = await body(); const e = normEmail(b.email);
    if (!validEmail(e)) return fail("Escribe un correo válido.");
    await env.DB.prepare("INSERT OR REPLACE INTO recipients (email, label, created_at) VALUES (?,?,?)").bind(e, b.label || "", now()).run();
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/recipients\/(.+)$/)) && m === "DELETE") {
    if (!isAdmin) return fail("Solo el administrador puede quitar correos.", 403);
    await env.DB.prepare("DELETE FROM recipients WHERE email = ?").bind(normEmail(decodeURIComponent(mm[1]))).run();
    return json({ ok: true });
  }
  if (p === "/send" && m === "POST") {
    const b = await body(); const to = normEmail(b.to);
    const allowed = await env.DB.prepare("SELECT email FROM recipients WHERE email = ?").bind(to).first();
    if (!allowed) return fail("Ese correo no está autorizado para recibir documentos.", 403);
    const items = [], proofs = [], missingProof = [];
    for (const id of (b.invoice_ids || []).slice(0, 100)) {
      const r = await env.DB.prepare("SELECT i.id, i.invoice_number, i.title, i.issue_date, i.total, i.currency, i.card_id, i.card_last4, s.name AS supplier, f.id AS fid, f.r2_key, f.filename, f.mime, f.size FROM invoices i LEFT JOIN suppliers s ON s.id = i.supplier_id JOIN files f ON f.id = i.file_id WHERE i.id = ?").bind(id).first();
      if (!r) continue;
      let pay = "";
      if (b.with_payment && r.card_id) {
        const c = await env.DB.prepare("SELECT * FROM cards WHERE id = ?").bind(r.card_id).first();
        if (c) {
          pay = cardLabel(c);
          const st = r.issue_date ? await env.DB.prepare("SELECT cc.closing_date, f.id AS fid, f.r2_key, f.filename, f.mime, f.size FROM card_cycles cc JOIN files f ON f.id = cc.file_id WHERE cc.card_id = ? AND cc.closing_date >= ? ORDER BY cc.closing_date LIMIT 1").bind(c.id, r.issue_date).first() : null;
          if (st && !items.some((x) => x.fid === st.fid)) proofs.push({ kind: "estado de cuenta", id: st.fid, label: `Estado de cuenta ${c.nickname} •••• ${c.last4} (cierre ${st.closing_date})`, ...st });
          else if (!st) missingProof.push(r.invoice_number || r.title || r.issue_date || "factura");
        }
      } else if (b.with_payment && r.card_last4) pay = `Tarjeta terminada en ${r.card_last4}`;
      items.push({ kind: "factura", pay, label: [r.supplier, r.invoice_number || r.title, r.issue_date, r.total != null ? `${r.total} ${r.currency || ""}` : ""].filter(Boolean).join(" · "), ...r });
    }
    for (const id of (b.doc_ids || []).slice(0, 100)) {
      const r = await env.DB.prepare("SELECT d.id, d.title, d.issued_on, e.name AS entity, f.id AS fid, f.r2_key, f.filename, f.mime, f.size FROM company_docs d JOIN entities e ON e.id = d.entity_id JOIN files f ON f.id = d.file_id WHERE d.id = ?").bind(id).first();
      if (r) items.push({ kind: "documento", label: [r.entity, r.title, r.issued_on].filter(Boolean).join(" · "), ...r });
    }
    if (!items.length) return fail("No hay archivos para enviar.");
    items.push(...proofs);
    const batches = []; let cur = [], size = 0;
    for (const it of items) {
      if (it.size > MAX_EMAIL_BYTES) return fail(`"${it.filename}" pesa ${(it.size / 1048576).toFixed(1)} MB y el correo acepta hasta 3,5 MB por archivo. Descárgalo y súbelo directo.`);
      if ((size + it.size > MAX_EMAIL_BYTES || cur.length >= MAX_EMAIL_FILES) && cur.length) { batches.push(cur); cur = []; size = 0; }
      cur.push(it); size += it.size;
    }
    if (cur.length) batches.push(cur);
    let n = 0;
    for (const batch of batches) {
      n++;
      const subject = (b.subject || (batch.length === 1 ? batch[0].label : `${items.length} documentos de la intranet`)) + (batches.length > 1 ? ` (parte ${n} de ${batches.length})` : "");
      const attachments = [];
      for (const it of batch) {
        const obj = await env.FILES.get(it.r2_key);
        if (obj) attachments.push({ filename: it.filename, mime: it.mime, bytes: new Uint8Array(await obj.arrayBuffer()) });
      }
      const text = "Archivos enviados desde la intranet Starkum:\n\n" + batch.map((it, i) => `${i + 1}. ${it.label} (${it.filename})${it.pay ? "\n   Pagada con: " + it.pay : ""}`).join("\n") + `\n\nEnviado por ${user.email} el ${new Date().toLocaleString("es-US", { timeZone: "America/Chicago" })}.`;
      const sendId = uid();
      try {
        await sendMail(env, { to, subject, text, attachments, devNote: `adjuntos: ${attachments.map((a) => a.filename).join(", ")}` });
        await env.DB.prepare("INSERT INTO sends (id, to_email, subject, items, sent_by, sent_at, ok) VALUES (?,?,?,?,?,?,1)").bind(sendId, to, subject, JSON.stringify(batch.map((it) => ({ kind: it.kind, id: it.id, label: it.label }))), user.email, now()).run();
      } catch (e) {
        await env.DB.prepare("INSERT INTO sends (id, to_email, subject, items, sent_by, sent_at, ok, error) VALUES (?,?,?,?,?,?,0,?)").bind(sendId, to, subject, JSON.stringify(batch.map((it) => ({ kind: it.kind, id: it.id }))), user.email, now(), String(e.message || e)).run();
        return fail("No se pudo enviar el correo: " + (e.message || e), 502);
      }
    }
    return json({ ok: true, emails: batches.length, files: items.length, proofs: proofs.length, missing_proof: missingProof });
  }
  if (p === "/sends") return json({ sends: (await env.DB.prepare("SELECT * FROM sends ORDER BY sent_at DESC LIMIT 50").all()).results });

  // Accesos y ajustes
  if (p === "/users" && m === "GET") return json({ owner: ownerEmail(env), users: (await env.DB.prepare("SELECT email, name, role, active, created_at, access FROM users ORDER BY created_at").all()).results.map((u) => ({ ...u, access: parseAccess(u.access) })) });
  if (p === "/users" && m === "POST") {
    if (!isAdmin) return fail("Solo el administrador puede dar acceso.", 403);
    const b = await body(); const e = normEmail(b.email);
    if (!validEmail(e)) return fail("Escribe un correo válido.");
    if (e === user.email && b.role !== "admin") return fail("No puedes quitarte el rol de administrador a ti mismo.");
    if (e === ownerEmail(env) && !isOwner) return fail("Solo el dueño puede cambiar su propio acceso.", 403);
    // Qué puede ver: empresas (sí/no) y perfiles de finanzas. Solo el dueño autoriza perfiles o quita las empresas.
    let access = null;
    if (b.access && typeof b.access === "object") {
      const known = ["personal", ...(await listSpaces(env)).map((x) => x.id)];
      const levels = {};
      if (b.access.levels && typeof b.access.levels === "object") for (const [k, l] of Object.entries(b.access.levels)) { if (known.includes(k) && (l === "admin" || l === "viewer")) levels[k] = k === "personal" ? "viewer" : l; }
      else for (const k of Array.isArray(b.access.spaces) ? b.access.spaces : []) if (known.includes(String(k))) levels[String(k)] = "admin";
      const a = { companies: b.access.companies !== false, levels };
      if ((Object.keys(levels).length || !a.companies) && !isOwner) return fail("Solo el dueño puede autorizar perfiles de finanzas.", 403);
      if (!a.companies && !Object.keys(levels).length) return fail("Elige al menos una cosa a la que tendrá acceso.");
      if (e !== ownerEmail(env)) access = JSON.stringify(a);
    }
    const prev = await env.DB.prepare("SELECT access FROM users WHERE email = ?").bind(e).first();
    await env.DB.prepare("INSERT INTO users (email, name, role, active, created_at, access) VALUES (?,?,?,1,?,?) ON CONFLICT(email) DO UPDATE SET name = excluded.name, role = excluded.role, active = 1, access = excluded.access").bind(e, b.name || "", ROLES.includes(b.role) ? b.role : "standard", now(), access ?? prev?.access ?? null).run();
    // Si le cambian los accesos, se cierra su sesión para que entre con los nuevos
    if (access !== null && prev && prev.access !== access) await env.DB.prepare("DELETE FROM sessions WHERE email = ?").bind(e).run();
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/users\/(.+)$/)) && m === "DELETE") {
    if (!isAdmin) return fail("Solo el administrador puede quitar accesos.", 403);
    const e = normEmail(decodeURIComponent(mm[1]));
    if (e === user.email) return fail("No puedes quitarte el acceso a ti mismo.");
    await env.DB.batch([env.DB.prepare("UPDATE users SET active = 0 WHERE email = ?").bind(e), env.DB.prepare("DELETE FROM sessions WHERE email = ?").bind(e)]);
    return json({ ok: true });
  }
  if (p === "/usage") {
    const u = await env.DB.prepare("SELECT COALESCE(SUM(size),0) AS bytes, COALESCE(SUM(original_size),0) AS original, COUNT(*) AS n FROM files").first();
    return json({ ...u, free: STORAGE_FREE_BYTES, claude: { configured: !!env.ANTHROPIC_API_KEY, ...(await claudeSpend(env)), cap: Number(env.CLAUDE_MONTHLY_CAP_USD || 2) }, ai: !!env.AI });
  }

  return fail("Ruta no encontrada.", 404);
}

async function authRoutes(req, env, url) {
  const p = url.pathname;
  if (p === "/api/auth/request" && req.method === "POST") {
    const { email } = await req.json().catch(() => ({}));
    const e = normEmail(email);
    if (!validEmail(e)) return fail("Escribe un correo válido.");
    const user = await env.DB.prepare("SELECT email, name FROM users WHERE email = ? AND active = 1").bind(e).first();
    if (user) {
      const prev = await env.DB.prepare("SELECT sent_at FROM login_codes WHERE email = ?").bind(e).first();
      if (prev && Date.now() - prev.sent_at < 45_000) return json({ ok: true, wait: true });
      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, "0");
      await env.DB.prepare("INSERT OR REPLACE INTO login_codes (email, code_hash, expires_at, attempts, sent_at) VALUES (?,?,?,0,?)").bind(e, await sha256(e + ":" + code), Date.now() + 10 * 60_000, Date.now()).run();
      // Se envía a la persona y, si no es el dueño, una copia al dueño: así puede pasarle el código si a su correo no le llega
      const owner = ownerEmail(env); let sentUser = true, sentOwner = false, why = "";
      try { await sendMail(env, {
        to: e, subject: `Tu código de acceso: ${code}`,
        text: `Tu código para entrar a la intranet Starkum es ${code}.\n\nVence en 10 minutos. Si no lo pediste, ignora este correo.`,
        html: `<div style="font-family:Arial,sans-serif;font-size:15px;color:#14232b"><p>Tu código para entrar a la intranet Starkum es:</p><p style="font-size:30px;font-weight:bold;letter-spacing:6px">${code}</p><p style="color:#5b6b73">Vence en 10 minutos. Si no lo pediste, ignora este correo.</p></div>`,
        devNote: `código ${code}`,
      }); } catch (err) { sentUser = false; why = err.message || ""; console.log("login mail " + e + ": " + why); }
      if (e !== owner) {
        const who = (user.name || e).replace(/[<>&]/g, "");
        try { await sendMail(env, {
          to: owner, subject: `Código de acceso de ${who}: ${code}`,
          text: `${who} (${e}) pidió entrar a la intranet Starkum.\n\nSu código es ${code} y vence en 10 minutos.${sentUser ? "" : "\n\nA su correo no se pudo enviar: pásaselo tú."}\n\nSi no fue esa persona, no lo compartas.`,
          html: `<div style="font-family:Arial,sans-serif;font-size:15px;color:#14232b"><p><b>${who}</b> (${e}) pidió entrar a la intranet Starkum. Su código es:</p><p style="font-size:30px;font-weight:bold;letter-spacing:6px">${code}</p><p style="color:#5b6b73">Vence en 10 minutos.${sentUser ? "" : " A su correo no se pudo enviar: pásaselo tú."} Si no fue esa persona, no lo compartas.</p></div>`,
          devNote: `copia código ${code}`,
        }); sentOwner = true; } catch (err) { console.log("login mail copy: " + err.message); }
      }
      if (!sentUser && !sentOwner) { await env.DB.prepare("DELETE FROM login_codes WHERE email = ?").bind(e).run(); return fail("No se pudo enviar el código. Inténtalo en unos minutos.", 503); }
      if (!sentUser) return json({ ok: true, via_admin: true });
    }
    return json({ ok: true });
  }
  if (p === "/api/auth/verify" && req.method === "POST") {
    const { email, code } = await req.json().catch(() => ({}));
    const e = normEmail(email);
    const row = await env.DB.prepare("SELECT * FROM login_codes WHERE email = ?").bind(e).first();
    if (!row || row.expires_at < Date.now()) return fail("El código venció o no existe. Pide uno nuevo.", 401);
    if (row.attempts >= 5) return fail("Demasiados intentos. Pide un código nuevo.", 429);
    if ((await sha256(e + ":" + String(code || "").trim())) !== row.code_hash) {
      await env.DB.prepare("UPDATE login_codes SET attempts = attempts + 1 WHERE email = ?").bind(e).run();
      return fail("El código no coincide. Revisa el correo e inténtalo de nuevo.", 401);
    }
    const token = randomHex(32);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM login_codes WHERE email = ?").bind(e),
      env.DB.prepare("INSERT INTO sessions (token_hash, email, expires_at, created_at) VALUES (?,?,?,?)").bind(await sha256(token), e, Date.now() + SESSION_DAYS * 864e5, Date.now()),
    ]);
    return json({ ok: true }, 200, { "set-cookie": sessionCookie(token, SESSION_DAYS * 86400) });
  }
  return null;
}

// ---------- aviso diario de vencimientos ----------
async function dailyDigest(env) {
  await ensureSchema(env);
  const in30 = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
  const in7 = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10);
  const [dls, docs, invs] = await Promise.all([
    env.DB.prepare("SELECT d.title, d.due_on, e.name AS entity FROM deadlines d LEFT JOIN entities e ON e.id = d.entity_id WHERE d.done = 0 AND d.due_on <= ? ORDER BY d.due_on").bind(in30).all(),
    env.DB.prepare("SELECT d.title, d.expires_on, e.name AS entity FROM company_docs d JOIN entities e ON e.id = d.entity_id WHERE d.expires_on IS NOT NULL AND d.expires_on <= ? AND d.version = (SELECT MAX(version) FROM company_docs x WHERE x.group_id = d.group_id) ORDER BY d.expires_on").bind(in30).all(),
    env.DB.prepare("SELECT i.invoice_number, i.due_date, i.total, s.name AS supplier FROM invoices i LEFT JOIN suppliers s ON s.id = i.supplier_id WHERE i.payment_status = 'pendiente' AND i.due_date IS NOT NULL AND i.due_date <= ? ORDER BY i.due_date").bind(in7).all(),
  ]);
  await ensureCycles(env);
  const cardsDue = (await env.DB.prepare("SELECT cc.due_date, c.nickname, c.last4 FROM card_cycles cc JOIN cards c ON c.id = cc.card_id WHERE c.active = 1 AND c.card_type != 'debito' AND cc.paid = 0 AND cc.due_date <= ? AND cc.closing_date <= ? ORDER BY cc.due_date").bind(in7, new Date().toISOString().slice(0, 10)).all()).results;
  const cases = (await env.DB.prepare("SELECT title, case_number, due_date FROM amazon_cases WHERE status = 'abierto' AND due_date IS NOT NULL AND due_date <= ? ORDER BY due_date").bind(in7).all()).results;
  const tax = (await env.DB.prepare("SELECT tp.label, tp.due_date, o.name FROM tax_periods tp JOIN tax_obligations o ON o.id = tp.obligation_id WHERE o.active = 1 AND tp.status = 'pendiente' AND tp.due_date <= ? ORDER BY tp.due_date").bind(in30).all()).results;
  const today = new Date().toISOString().slice(0, 10);
  const lines = [
    ...tax.map((t) => `• ${t.due_date} — ${t.due_date < today ? "VENCIDA: " : ""}presentar ${t.name} (${t.label})`),
    ...cases.map((c) => `• ${c.due_date} — responder a Amazon: ${c.title}${c.case_number ? " (caso " + c.case_number + ")" : ""}`),
    ...cardsDue.map((c) => `• ${c.due_date} — ${c.due_date < today ? "VENCIDO: " : ""}pagar el TOTAL de la tarjeta ${c.nickname} •••• ${c.last4} (no solo el mínimo)`),
    ...dls.results.map((d) => `• ${d.due_on} — ${d.title}${d.entity ? " (" + d.entity + ")" : ""}`),
    ...docs.results.map((d) => `• ${d.expires_on} — vence ${d.title} (${d.entity})`),
    ...invs.results.map((i) => `• ${i.due_date} — pagar factura ${i.invoice_number || ""} de ${i.supplier || "proveedor"}${i.total != null ? " por " + i.total : ""}`),
  ];
  const admin = normEmail(env.ADMIN_EMAIL);
  if (!lines.length || !admin) return;
  await sendMail(env, { to: admin, subject: `Intranet Starkum: ${lines.length} fecha(s) próxima(s)`, text: "Próximos vencimientos:\n\n" + lines.join("\n") + "\n\nRevísalos en la intranet." });
}

// ---------- logo ----------
// ---------- emblema Starkum: Holdings y Group unidos por una órbita (vector) ----------
const LLC_ICON_URL = "https://starkumholdings.com/wp-content/uploads/2026/08/starkum-icon-final_1.png";
async function brandSource(env, key, src) {
  const o = await env.FILES.get(key);
  if (o) return { buf: await o.arrayBuffer(), type: o.httpMetadata?.contentType || "image/png" };
  const r = await fetch(src);
  if (!r.ok) throw new Error("No se pudo cargar " + src);
  const buf = await r.arrayBuffer(); const type = r.headers.get("content-type") || "image/png";
  await env.FILES.put(key, buf, { httpMetadata: { contentType: type } });
  return { buf, type };
}
let emblemSvg = null;
async function serveEmblem(env) {
  if (!emblemSvg) {
    const [l, g] = await Promise.all([brandSource(env, "brand/src-llc-icon", LLC_ICON_URL), brandSource(env, "brand/src-sas-icon", SAS_LOGO_URL)]);
    const uri = (x) => `data:${x.type};base64,${b64(new Uint8Array(x.buf))}`;
    emblemSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 110" width="200" height="110">
<defs>
<linearGradient id="bk" x1="0" x2="1"><stop offset="0" stop-color="#9aa5ac"/><stop offset=".5" stop-color="#8fa69a"/><stop offset="1" stop-color="#7fa592"/></linearGradient>
<linearGradient id="fr" x1="0" x2="1"><stop offset="0" stop-color="#3e474e"/><stop offset=".2" stop-color="#a3adb3"/><stop offset=".48" stop-color="#56636a"/><stop offset=".78" stop-color="#5b8f74"/><stop offset="1" stop-color="#2b5843"/></linearGradient>
<linearGradient id="hl" x1="0" x2="1"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".35" stop-color="#fff" stop-opacity=".8"/><stop offset=".65" stop-color="#fff" stop-opacity=".6"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>
<radialGradient id="sh" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#1c2a30" stop-opacity=".2"/><stop offset="1" stop-color="#1c2a30" stop-opacity="0"/></radialGradient>
</defs>
<ellipse cx="100" cy="92" rx="70" ry="7" fill="url(#sh)"/>
<g transform="rotate(-11 100 56)"><path d="M17 54 A83 27 0 0 1 183 54" fill="none" stroke="url(#bk)" stroke-width="2.2" stroke-linecap="round" opacity=".85"/></g>
<image href="${uri(l)}" x="26" y="31" width="64" height="51"/>
<image href="${uri(g)}" x="108" y="10" width="68" height="79"/>
<g transform="rotate(-11 100 56)">
<path d="M183 54 A83 27 0 0 1 17 54 A83 33.5 0 0 0 183 54 Z" fill="url(#fr)"/>
<path d="M168 66 A83 30 0 0 1 32 66" fill="none" stroke="url(#hl)" stroke-width=".9" stroke-linecap="round"/>
<path d="M17 54 l-6.5 1.2 L17.5 40 L23.5 56.2 Z" fill="#59636a"/>
<path d="M183 54 l6.5 -1.2 L182.5 68 L176.5 51.8 Z" fill="#2b5843"/>
</g></svg>`;
  }
  return new Response(emblemSvg, { headers: { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "public, max-age=86400", "x-content-type-options": "nosniff" } });
}
async function serveAppIcon(env) {
  const o = await env.FILES.get("brand/app-icon.png");
  if (!o) return serveLogo(env);
  return new Response(o.body, { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } });
}
async function serveLogo(env) {
  let obj = await env.FILES.get("brand/logo.png");
  if (!obj) {
    const r = await fetch(env.LOGO_URL || LOGO_URL);
    if (!r.ok) return new Response("", { status: 404 });
    const buf = await r.arrayBuffer();
    await env.FILES.put("brand/logo.png", buf, { httpMetadata: { contentType: r.headers.get("content-type") || "image/png" } });
    return new Response(buf, { headers: { "content-type": r.headers.get("content-type") || "image/png", "cache-control": "public, max-age=86400" } });
  }
  return new Response(obj.body, { headers: { "content-type": obj.httpMetadata?.contentType || "image/png", "cache-control": "public, max-age=86400" } });
}

// ---------- página ----------
const SECURITY_HEADERS = {
  "x-frame-options": "DENY", "referrer-policy": "same-origin", "x-content-type-options": "nosniff",
  "strict-transport-security": "max-age=31536000",
  "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com; worker-src 'self' blob: https://cdnjs.cloudflare.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; frame-src 'self' blob:; object-src 'self'; connect-src 'self'",
};

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    try {
      await ensureSchema(env);
      if (url.pathname === "/logo.png") return await serveLogo(env);
      if (url.pathname === "/brand/emblem.svg") return await serveEmblem(env);
      if (url.pathname === "/apple-touch-icon.png") return await serveAppIcon(env);
      if (url.pathname.startsWith("/api/")) {
        if (req.method !== "GET" && req.headers.get("origin") && new URL(req.headers.get("origin")).host !== url.host) return fail("Origen no permitido.", 403);
        const auth = await authRoutes(req, env, url);
        if (auth) return auth;
        const user = await currentUser(req, env);
        if (!user) return fail("Inicia sesión.", 401);
        const fm = url.pathname.match(/^\/api\/files\/([\w-]+)$/);
        if (fm) return serveFile(env, fm[1], url.searchParams.get("download") === "1");
        return await api(req, env, url, user);
      }
      return new Response(APP_HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...SECURITY_HEADERS } });
    } catch (e) {
      console.error(e);
      return fail("Error interno: " + (e.message || e), 500);
    }
  },
  async scheduled(event, env, ctx) {
    // 13:07 UTC: resumen diario + sincronización larga. Cada 3 horas: solo saldos y movimientos recientes,
    // porque SimpleFIN actualiza cada banco una vez al día a horas distintas y así se recoge pronto.
    const daily = !event?.cron || event.cron === "7 13 * * *";
    if (daily) ctx.waitUntil(dailyDigest(env));
    ctx.waitUntil((async () => { try { await ensureSchema(env); for (const r of (await env.DB.prepare("SELECT key FROM settings WHERE key = 'sfin_access' OR key LIKE 'sfin_access:%'").all()).results) { try { await sfinSync(env, daily ? 30 : 7, null, r.key.split(":")[1] || "personal"); } catch (e) { console.log("sfin " + r.key + ": " + e.message); } } } catch (e) { console.log("sincronización SimpleFIN:", e.message); } })());
  },
};
