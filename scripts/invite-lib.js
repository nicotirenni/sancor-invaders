// Arma y (si se pide) manda el mail de invitación a novedades. Por defecto no manda nada.
const fs = require('fs');
const path = require('path');
const { signToken, eachAccount, eligibleForInvite, normEmail } = require('../api/_optin');

const TEMPLATE_DIR = path.join(__dirname, '..', 'emails', 'optin-invite');
const SITE = 'https://www.dronesinvasores.com';

function parseArgs(argv) {
  const out = { send: false, batch: 50, delay: 500 };
  const at = i => (i + 1 < argv.length ? argv[i + 1] : undefined);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--send') out.send = true;
    else if (a === '--dry-run') out.send = false;
    else if (a === '--batch') { const n = Number(at(i)); if (Number.isFinite(n) && n >= 0) out.batch = Math.floor(n); i++; }
    else if (a === '--delay') { const n = Number(at(i)); if (Number.isFinite(n) && n >= 0) out.delay = Math.floor(n); i++; }
  }
  return out;
}
function loadTemplate(dir) {
  const read = name => fs.readFileSync(path.join(dir, name), 'utf8');
  return { subject: read('subject.txt').trim(), text: read('body.txt'), html: read('body.html') };
}
function fill(tpl, vars) {
  return String(tpl).replace(/\{(nick|optin_url)\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k])));
}
function safeNick(nick) {
  const s = String(nick || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 16);
  return s || 'jugador';
}
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function assertTemplate(tpl) {
  if (!tpl || !tpl.subject || !tpl.text || !tpl.html) throw new Error('Falta la plantilla emails/optin-invite.');
  if (!tpl.text.includes('{nick}') || !tpl.html.includes('{nick}')) throw new Error('La plantilla no tiene {nick}.');
  if (!tpl.text.includes('{optin_url}') || !tpl.html.includes('{optin_url}')) throw new Error('La plantilla no tiene {optin_url}.');
}

async function runInvite(opts) {
  const args = parseArgs(opts.argv || []);
  const log = opts.log || (() => {});
  const redis = opts.redis;
  const sleep = opts.sleep || (ms => new Promise(r => setTimeout(r, ms)));
  const now = opts.now || Date.now();
  const site = String(opts.site || SITE).replace(/\/$/, '');
  const tpl = opts.template || loadTemplate(opts.templateDir || TEMPLATE_DIR);
  assertTemplate(tpl);
  const todo = [];
  await eachAccount(redis, (key, u) => { if (eligibleForInvite(u)) todo.push(key); });
  if (!args.send) {
    log(`Dry-run: ${todo.length} cuentas. No se envió ningún mail.`);
    return { dryRun: true, count: todo.length, sent: 0, failed: 0 };
  }
  if (typeof opts.secret !== 'string' || opts.secret.length < 16) {
    throw new Error('Falta OPTIN_SECRET.');
  }
  if (typeof opts.sendMail !== 'function') throw new Error('Falta el envío de mail.');
  const list = args.batch > 0 ? todo.slice(0, args.batch) : todo;
  let sent = 0, failed = 0;
  for (let i = 0; i < list.length; i++) {
    const key = list[i];
    let raw;
    try { [raw] = await redis([['GET', key]]); } catch { failed++; continue; }
    if (!raw) continue;
    let u;
    try { u = JSON.parse(raw); } catch { continue; }
    if (!eligibleForInvite(u)) continue;
    const email = normEmail(u.email);
    const lock = 'sancor:invite:' + email;
    let got;
    try { [got] = await redis([['SET', lock, '1', 'EX', 600, 'NX']]); }
    catch { failed++; continue; }
    if (!got) continue;
    let token;
    try { token = signToken(email, 'in', { secret: opts.secret, now }); }
    catch { try { await redis([['DEL', lock]]); } catch { /* el candado vence solo */ } failed++; continue; }
    const optinUrl = `${site}/api/optin?t=${encodeURIComponent(token)}`;
    const nick = safeNick(u.nick);
    const subject = fill(tpl.subject, { nick, optin_url: optinUrl }).replace(/[\r\n]+/g, ' ').trim();
    const text = fill(tpl.text, { nick, optin_url: optinUrl });
    const html = fill(tpl.html, { nick: esc(nick), optin_url: esc(optinUrl) });
    let r;
    try { r = await opts.sendMail({ to: email, subject, html, text }); }
    catch { r = { ok: false }; }
    if (!r || !r.ok) {
      try { await redis([['DEL', lock]]); } catch { /* se puede reintentar cuando venza */ }
      failed++;
    } else {
      try {
        const [fresh] = await redis([['GET', key]]);
        const cur = fresh ? JSON.parse(fresh) : null;
        if (cur && typeof cur === 'object') {
          cur.optinInviteSentAt = now;
          await redis([['SET', key, JSON.stringify(cur)]]);
        }
      } catch { /* el mail salió; el candado evita un duplicado inmediato */ }
      sent++;
    }
    if (args.delay && i < list.length - 1) await sleep(args.delay);
  }
  log(`Enviados: ${sent}. Fallidos: ${failed}. En este lote: ${list.length}. Sin invitar antes de este envío: ${todo.length}.`);
  return { dryRun: false, count: todo.length, sent, failed };
}

function safeError(e) {
  const m = e && e.message ? String(e.message) : 'No se pudo completar.';
  if (/bearer|token|secret|https?:|KV_|UPSTASH|RESEND|OPTIN_SECRET=|eyJ/i.test(m)) return 'No se pudo completar.';
  return m.slice(0, 200);
}

async function runCli(argv) {
  const { redis, ready } = require('../api/_redis');
  const { sendMail } = require('../api/_mail');
  const args = parseArgs(argv);
  if (!ready()) {
    console.error('Falta la base (UPSTASH_REDIS_REST_URL o KV_REST_API_URL, y el token).');
    return 1;
  }
  if (args.send && !process.env.RESEND_API_KEY) { console.error('Falta RESEND_API_KEY.'); return 1; }
  if (args.send && !(typeof process.env.OPTIN_SECRET === 'string' && process.env.OPTIN_SECRET.length >= 16)) {
    console.error('Falta OPTIN_SECRET.');
    return 1;
  }
  try {
    await runInvite({
      argv, redis, sendMail, secret: process.env.OPTIN_SECRET, log: console.log, templateDir: TEMPLATE_DIR
    });
    return 0;
  } catch (e) {
    console.error(safeError(e));
    return 1;
  }
}

module.exports = { parseArgs, loadTemplate, fill, safeNick, runInvite, runCli, TEMPLATE_DIR, SITE };
