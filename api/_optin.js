// Consentimiento expreso para novedades (Ley 25.326). Apagado salvo que la persona lo pida.
// Los enlaces de un clic van firmados con OPTIN_SECRET. Sin ese secreto no se firma ni se acepta nada.
const crypto = require('crypto');

const OPTIN_TTL = 30 * 24 * 3600;     // el alta del mail vence a los 30 días
const OPTOUT_TTL = 365 * 24 * 3600;   // la baja que viaja en un mail dura un año
const MIN_SECRET = 16;

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function hasOptinSecret(secret) {
  return typeof secret === 'string' && secret.length >= MIN_SECRET;
}
function readSecret(opts) {
  const s = opts && Object.prototype.hasOwnProperty.call(opts, 'secret') ? opts.secret : process.env.OPTIN_SECRET;
  return hasOptinSecret(s) ? s : null;
}
function normEmail(email) {
  const e = String(email || '').trim().toLowerCase();
  if (!/^[^@\s]{1,64}@[^@\s]{1,190}$/.test(e) || e.length > 254) return null;
  return e;
}
function isOptedIn(u) {
  return !!(u && u.marketingOptIn === true);
}
function applyOptIn(u, now) {
  if (!u || typeof u !== 'object') throw new Error('cuenta');
  if (u.marketingOptIn !== true) u.marketingOptInAt = now;
  u.marketingOptIn = true;
  return u;
}
function applyOptOut(u, now) {
  if (!u || typeof u !== 'object') throw new Error('cuenta');
  u.marketingOptIn = false;
  u.marketingOptOutAt = now;
  return u;
}
// A quién se le puede mandar el pedido de alta: no aceptó, no rechazó y no se lo pedimos ya.
function eligibleForInvite(u) {
  if (!u || typeof u !== 'object') return false;
  if (u.marketingOptIn === true) return false;
  if (u.optinInviteSentAt) return false;
  if (u.marketingOptOutAt) return false;
  return !!normEmail(u.email);
}

function signToken(email, purpose, opts = {}) {
  const secret = readSecret(opts);
  if (!secret) { const e = new Error('OPTIN_SECRET'); e.code = 'CONFIG'; throw e; }
  if (purpose !== 'in' && purpose !== 'out') throw new Error('purpose');
  const e = normEmail(email);
  if (!e) throw new Error('email');
  const now = Math.floor((opts.now || Date.now()) / 1000);
  const ttl = Number.isFinite(opts.ttl) ? opts.ttl : (purpose === 'in' ? OPTIN_TTL : OPTOUT_TTL);
  const body = Buffer.from(JSON.stringify({ e, p: purpose, x: now + ttl })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return body + '.' + sig;
}
function verifyToken(token, purpose, opts = {}) {
  const secret = readSecret(opts);
  if (!secret) return { ok: false, error: 'config' };
  if (purpose !== 'in' && purpose !== 'out') return { ok: false, error: 'bad' };
  const raw = String(token || '');
  if (raw.length < 20 || raw.length > 2000) return { ok: false, error: 'bad' };
  const dot = raw.indexOf('.');
  if (dot <= 0 || raw.indexOf('.', dot + 1) !== -1) return { ok: false, error: 'bad' };
  const body = raw.slice(0, dot), sig = raw.slice(dot + 1);
  const expect = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, error: 'bad' };
  let data;
  try { data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); }
  catch { return { ok: false, error: 'bad' }; }
  if (!data || data.p !== purpose || typeof data.x !== 'number' || !Number.isFinite(data.x)) return { ok: false, error: 'bad' };
  const email = normEmail(data.e);
  if (!email || email !== data.e) return { ok: false, error: 'bad' };
  const now = Math.floor((opts.now || Date.now()) / 1000);
  if (now >= data.x) return { ok: false, error: 'expired' };
  return { ok: true, email };
}

function csvCell(v) {
  const s = String(v ?? '');
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function toCsv(rows) {
  return rows.map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

// SCAN de sancor:acct:*. El cursor vuelve a "0" cuando termina.
async function eachAccount(redis, fn) {
  let cur = '0';
  const seen = new Set();
  for (let hop = 0; hop < 10000; hop++) {
    const [res] = await redis([['SCAN', cur, 'MATCH', 'sancor:acct:*', 'COUNT', 200]]);
    if (!res || !Array.isArray(res)) throw new Error('scan');
    const next = String(res[0]);
    const keys = (Array.isArray(res[1]) ? res[1] : []).filter(k => typeof k === 'string' && k.startsWith('sancor:acct:') && !seen.has(k));
    keys.forEach(k => seen.add(k));
    for (let i = 0; i < keys.length; i += 100) {
      const chunk = keys.slice(i, i + 100);
      const raws = await redis(chunk.map(k => ['GET', k]));
      for (let j = 0; j < chunk.length; j++) {
        if (!raws[j]) continue;
        let u;
        try { u = JSON.parse(raws[j]); } catch { continue; }
        if (!u || typeof u !== 'object') continue;
        await fn(chunk[j], u);
      }
    }
    if (next === '0') return;
    if (next === cur) throw new Error('scan');
    cur = next;
  }
  throw new Error('scan');
}
async function accountCounts(redis) {
  let total = 0, optedIn = 0;
  await eachAccount(redis, (_k, u) => { total++; if (isOptedIn(u)) optedIn++; });
  return { total, optedIn };
}
async function exportOptInCsv(redis) {
  const rows = [];
  await eachAccount(redis, (_k, u) => {
    if (!isOptedIn(u) || typeof u.email !== 'string') return;
    const email = normEmail(u.email);
    if (!email) return;
    const at = typeof u.marketingOptInAt === 'number' && Number.isFinite(u.marketingOptInAt) ? new Date(u.marketingOptInAt).toISOString() : '';
    rows.push([email, at]);
  });
  rows.sort((a, b) => a[0].localeCompare(b[0]));
  return toCsv([['email', 'marketingOptInAt'], ...rows]);
}

function page(title, texts, extra) {
  const ps = texts.map(t => `<p>${esc(t)}</p>`).join('') + (extra || '');
  return `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${esc(title)} · Drones Invasores</title>
<style>
  :root{color-scheme:dark} body{margin:0;background:#05060f;color:#dfe6ff;font:500 17px/1.5 'Segoe UI',system-ui,sans-serif}
  main{max-width:560px;margin:0 auto;padding:48px 20px} h1{font-size:32px;line-height:1.1;color:#fff;margin:0 0 12px}
  p{margin:0 0 14px} a{color:#74c0f5} .back{display:inline-block;margin-top:12px;padding:.75em 1.2em;border-radius:10px;background:#d62068;color:#fff;text-decoration:none;font-weight:700}
</style></head><body><main>
  <h1>${esc(title)}</h1>
  ${ps}
  <a class="back" href="/">Volver al juego</a>
</main></body></html>`;
}
function sendPage(res, code, html) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.status(code).end(html);
}
function tokenOf(req) {
  if (req.query && typeof req.query.t === 'string') return req.query.t;
  try { return new URL(req.url || '/', 'https://www.dronesinvasores.com').searchParams.get('t') || ''; }
  catch { return ''; }
}

async function handleConsent(req, res, deps) {
  const purpose = deps.purpose === 'out' ? 'out' : 'in';
  const method = req.method || 'GET';
  if (method !== 'GET' && method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return sendPage(res, 405, page('No se puede', ['Este enlace se abre en el navegador.']));
  }
  if (!deps.ready()) return sendPage(res, 501, page('No disponible', ['Ahora no podemos guardar tu elección. Probá más tarde desde tu cuenta.']));
  const secret = readSecret(deps);
  if (!secret) return sendPage(res, 501, page('No disponible', ['Falta configurar el enlace. Probá más tarde desde tu cuenta.']));
  const v = verifyToken(tokenOf(req), purpose, { secret, now: deps.now });
  if (!v.ok) {
    const msg = v.error === 'expired'
      ? 'Este enlace venció. Podés elegir desde tu cuenta en el juego.'
      : 'Este enlace no es válido. Si querés cambiar la elección, entrá a tu cuenta en el juego.';
    return sendPage(res, 400, page(v.error === 'expired' ? 'Enlace vencido' : 'Enlace inválido', [msg]));
  }
  const key = deps.acctKey(v.email);
  let raw;
  try { [raw] = await deps.redis([['GET', key]]); }
  catch { return sendPage(res, 502, page('No se pudo guardar', ['No pudimos conectar. Probá de nuevo en un rato.'])); }
  if (!raw) return sendPage(res, 404, page('No encontramos la cuenta', ['Ese mail ya no tiene cuenta en el juego.']));
  let u;
  try { u = JSON.parse(raw); } catch { return sendPage(res, 502, page('No se pudo guardar', ['No pudimos leer la cuenta. Probá de nuevo.'])); }
  const now = deps.now || Date.now();
  if (purpose === 'in') applyOptIn(u, now); else applyOptOut(u, now);
  try { await deps.redis([['SET', key, JSON.stringify(u)]]); }
  catch { return sendPage(res, 502, page('No se pudo guardar', ['No pudimos guardar tu elección. Probá de nuevo.'])); }
  if (purpose === 'in') {
    let bye = '<p>Podés cambiarlo cuando quieras desde tu cuenta. El juego sigue igual.</p>';
    try {
      const t = signToken(v.email, 'out', { secret, now });
      bye = `<p><a href="/api/optout?t=${encodeURIComponent(t)}">Si te arrepentís, date de baja acá</a>. También podés cambiarlo en tu cuenta. El juego sigue igual.</p>`;
    } catch { /* la página igual confirma el alta */ }
    return sendPage(res, 200, page('Listo', ['Aceptaste recibir novedades sobre otros productos del mismo creador.'], bye));
  }
  return sendPage(res, 200, page('Listo', ['Ya no te vamos a escribir sobre otros productos del mismo creador. El juego sigue igual.']));
}

module.exports = {
  OPTIN_TTL, OPTOUT_TTL, MIN_SECRET, hasOptinSecret, readSecret, normEmail, isOptedIn, applyOptIn, applyOptOut, eligibleForInvite,
  signToken, verifyToken, csvCell, toCsv, eachAccount, accountCounts, exportOptInCsv, handleConsent, page
};
