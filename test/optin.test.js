const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {
  OPTIN_TTL, signToken, verifyToken, isOptedIn, applyOptIn, applyOptOut, eligibleForInvite,
  handleConsent, accountCounts, exportOptInCsv, normEmail
} = require('../api/_optin');
const { acctKey } = require('../api/_redis');
const { parseArgs, loadTemplate, fill, runInvite, TEMPLATE_DIR } = require('../scripts/invite-lib');

const SECRET = 'test-secret-optin-32chars-min';
const START = 1_700_000_000_000;

function memRedis(initial = {}) {
  const kv = new Map(Object.entries(initial));
  const redis = async cmds => cmds.map(c => {
    const op = c[0];
    if (op === 'GET') return kv.has(c[1]) ? kv.get(c[1]) : null;
    if (op === 'DEL') { const had = kv.delete(c[1]); return had ? 1 : 0; }
    if (op === 'SET') {
      if (c.includes('NX') && kv.has(c[1])) return null;
      kv.set(c[1], String(c[2]));
      return 'OK';
    }
    if (op === 'SCAN') {
      const cur = Number(c[1]) || 0;
      const keys = [...kv.keys()].filter(k => k.startsWith('sancor:acct:')).sort();
      const countAt = c.indexOf('COUNT');
      const count = countAt >= 0 ? Number(c[countAt + 1]) : keys.length;
      const slice = keys.slice(cur, cur + count);
      const next = cur + count >= keys.length ? 0 : cur + count;
      return [String(next), slice];
    }
    throw new Error('op ' + op);
  });
  redis.kv = kv;
  return redis;
}
function fakeRes() {
  return {
    statusCode: 200, headers: {}, body: '',
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
    status(n) { this.statusCode = n; return this; },
    end(s) { this.body = s == null ? '' : String(s); return this; }
  };
}
function putAcct(kv, email, extra) {
  const u = { email, nick: 'Nico', marketingOptIn: false, ...extra };
  kv.set(acctKey(email), JSON.stringify(u));
  return u;
}

test('firmar y verificar ata el mail y el propósito', () => {
  const token = signToken('Persona@Mail.com', 'in', { secret: SECRET, now: START });
  const ok = verifyToken(token, 'in', { secret: SECRET, now: START });
  assert.equal(ok.ok, true);
  assert.equal(ok.email, 'persona@mail.com');
  assert.equal(verifyToken(token, 'out', { secret: SECRET, now: START }).ok, false);
});

test('un token tocado, vencido o con otro secreto no pasa', () => {
  const token = signToken('a@b.co', 'in', { secret: SECRET, now: START });
  const [body, sig] = token.split('.');
  const flipped = (body[0] === 'A' ? 'B' : 'A') + body.slice(1);
  assert.equal(verifyToken(flipped + '.' + sig, 'in', { secret: SECRET, now: START }).ok, false);
  assert.equal(verifyToken(token, 'in', { secret: SECRET + '-otra', now: START }).error, 'bad');
  const expMs = START + OPTIN_TTL * 1000;
  assert.equal(verifyToken(token, 'in', { secret: SECRET, now: expMs - 1000 }).ok, true);
  assert.equal(verifyToken(token, 'in', { secret: SECRET, now: expMs }).error, 'expired');
  assert.equal(verifyToken('no-es-un-token', 'in', { secret: SECRET }).error, 'bad');
});

test('sin secreto suficiente no se firma ni se verifica', () => {
  assert.throws(() => signToken('a@b.co', 'in', { secret: 'corto' }), /OPTIN_SECRET/);
  assert.equal(verifyToken('abc.def', 'in', { secret: '' }).error, 'config');
});

test('una cuenta vieja sin el campo no cuenta como aceptada', () => {
  assert.equal(isOptedIn({}), false);
  assert.equal(isOptedIn({ marketingOptIn: 'true' }), false);
  assert.equal(isOptedIn({ marketingOptIn: 1 }), false);
  assert.equal(isOptedIn({ email: 'a@b.co' }), false);
  assert.equal(isOptedIn({ marketingOptIn: true }), true);
});

test('opt-in guarda la fecha una sola vez y opt-out la baja', () => {
  const u = { email: 'a@b.co' };
  applyOptIn(u, 10);
  assert.equal(u.marketingOptIn, true);
  assert.equal(u.marketingOptInAt, 10);
  applyOptIn(u, 99);
  assert.equal(u.marketingOptInAt, 10);
  applyOptOut(u, 50);
  assert.equal(u.marketingOptIn, false);
  assert.equal(u.marketingOptOutAt, 50);
  assert.equal(isOptedIn(u), false);
});

test('el alta por enlace acepta y la baja revoca', async () => {
  const redis = memRedis();
  putAcct(redis.kv, 'persona@mail.com', {});
  const token = signToken('persona@mail.com', 'in', { secret: SECRET, now: START });
  const res = fakeRes();
  await handleConsent({ method: 'GET', url: '/api/optin?t=' + encodeURIComponent(token) }, res, {
    purpose: 'in', redis, ready: () => true, acctKey, secret: SECRET, now: START
  });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Aceptaste recibir novedades sobre otros productos del mismo creador/);
  assert.match(res.body, /\/api\/optout\?t=/);
  const saved = JSON.parse(redis.kv.get(acctKey('persona@mail.com')));
  assert.equal(saved.marketingOptIn, true);
  assert.equal(saved.marketingOptInAt, START);

  const out = verifyToken(res.body.match(/\/api\/optout\?t=([^"]+)/)[1], 'out', { secret: SECRET, now: START });
  assert.equal(out.ok, true);
  const resOut = fakeRes();
  await handleConsent({ method: 'GET', query: { t: decodeURIComponent(res.body.match(/\/api\/optout\?t=([^"]+)/)[1]) } }, resOut, {
    purpose: 'out', redis, ready: () => true, acctKey, secret: SECRET, now: START + 5
  });
  assert.equal(resOut.statusCode, 200);
  assert.match(resOut.body, /Ya no te vamos a escribir sobre otros productos del mismo creador/);
  const after = JSON.parse(redis.kv.get(acctKey('persona@mail.com')));
  assert.equal(after.marketingOptIn, false);
  assert.equal(after.marketingOptOutAt, START + 5);
  assert.equal(after.marketingOptInAt, START);
});

test('un enlace malo no escribe y sin secreto responde 501', async () => {
  const redis = memRedis();
  putAcct(redis.kv, 'a@b.co', {});
  const before = redis.kv.get(acctKey('a@b.co'));
  const res = fakeRes();
  await handleConsent({ method: 'GET', url: '/api/optin?t=basura' }, res, {
    purpose: 'in', redis, ready: () => true, acctKey, secret: SECRET, now: START
  });
  assert.equal(res.statusCode, 400);
  assert.equal(redis.kv.get(acctKey('a@b.co')), before);

  let called = false;
  const res2 = fakeRes();
  await handleConsent({ method: 'GET', url: '/api/optin?t=x' }, res2, {
    purpose: 'in', redis: async () => { called = true; throw new Error('no'); }, ready: () => true, acctKey, secret: 'corto'
  });
  assert.equal(res2.statusCode, 501);
  assert.equal(called, false);
});

test('SCAN cuenta cuentas y exporta solo los mails que aceptaron', async () => {
  const redis = memRedis();
  putAcct(redis.kv, 'si@b.co', { marketingOptIn: true, marketingOptInAt: START });
  putAcct(redis.kv, 'no@b.co', {});
  putAcct(redis.kv, 'vieja@b.co', { marketingOptIn: undefined });
  const counts = await accountCounts(redis);
  assert.deepEqual(counts, { total: 3, optedIn: 1 });
  const csv = await exportOptInCsv(redis);
  assert.equal(csv, 'email,marketingOptInAt\r\nsi@b.co,' + new Date(START).toISOString() + '\r\n');
  const quoted = require('../api/_optin').toCsv([['email'], ['a,b@c.co']]);
  assert.equal(quoted, 'email\r\n"a,b@c.co"\r\n');
});

test('la plantilla es el texto pedido y nada más en el cuerpo', () => {
  const tpl = loadTemplate(TEMPLATE_DIR);
  assert.equal(tpl.subject, 'Actualizamos nuestra política de privacidad');
  assert.equal(tpl.text.replace(/\n$/, ''), [
    'Hola {nick},',
    '',
    'Actualizamos nuestra política de privacidad. La podés leer acá.',
    'https://www.dronesinvasores.com/privacidad',
    '',
    'Acepto recibir novedades',
    'de otros productos del mismo creador',
    '{optin_url}',
    '',
    '¡Gracias por jugar!',
    'Drones Invasores'
  ].join('\n'));
  const body = tpl.html.replace(/[\s\S]*<body[^>]*>/i, '').replace(/<\/body>[\s\S]*/i, '');
  const visible = body.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').replace(/\s+([.,!?;:])/g, '$1').trim();
  const phrases = [
    'Hola {nick},',
    'Actualizamos nuestra política de privacidad. La podés leer acá.',
    'Acepto recibir novedades de otros productos del mismo creador',
    '¡Gracias por jugar!',
    'Drones Invasores'
  ];
  let rest = visible;
  for (const p of phrases) {
    const i = rest.indexOf(p);
    assert.ok(i >= 0, p);
    rest = rest.slice(0, i) + rest.slice(i + p.length);
  }
  assert.equal(rest.replace(/\s+/g, ''), '');
  assert.match(tpl.html, /href="https:\/\/www\.dronesinvasores\.com\/privacidad"[^>]*>acá<\/a>/);
  assert.match(tpl.html, /href="\{optin_url\}"[^>]*>Acepto recibir novedades<\/a>/);
  assert.match(tpl.html, /de otros productos del mismo creador/);
  const filled = fill(tpl.text, { nick: 'Nico', optin_url: 'https://www.dronesinvasores.com/api/optin?t=abc' });
  assert.match(filled, /Hola Nico,/);
  assert.equal(normEmail('  A@B.CO '), 'a@b.co');
});

test('el pedido de alta en seco no manda ni escribe', async () => {
  const redis = memRedis();
  putAcct(redis.kv, 'a@b.co', { nick: 'Ana' });
  putAcct(redis.kv, 'ya@b.co', { marketingOptIn: true, marketingOptInAt: 1 });
  putAcct(redis.kv, 'pedido@b.co', { optinInviteSentAt: 1 });
  putAcct(redis.kv, 'no@b.co', { marketingOptOutAt: 1 });
  let sent = 0;
  const lines = [];
  const r = await runInvite({
    argv: [], redis, secret: SECRET, now: START, log: s => lines.push(s),
    sendMail: async () => { sent++; return { ok: true }; }
  });
  assert.equal(r.dryRun, true);
  assert.equal(r.count, 1);
  assert.equal(sent, 0);
  assert.match(lines[0], /Dry-run: 1 cuentas/);
  assert.equal(JSON.parse(redis.kv.get(acctKey('a@b.co'))).optinInviteSentAt, undefined);
  assert.equal(parseArgs(['--send', '--batch', '1', '--delay', '0']).send, true);
  assert.equal(parseArgs([]).send, false);
});

test('con --send manda el enlace firmado, anota el envío y no lo repite', async () => {
  const redis = memRedis();
  putAcct(redis.kv, 'a@b.co', { nick: 'Ana' });
  putAcct(redis.kv, 'b@b.co', { nick: 'Beto' });
  const mails = [];
  const first = await runInvite({
    argv: ['--send', '--batch', '1', '--delay', '0'], redis, secret: SECRET, now: START,
    sendMail: async mail => { mails.push(mail); return { ok: true }; }, log() {}
  });
  assert.equal(first.sent, 1);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].subject, 'Actualizamos nuestra política de privacidad');
  assert.match(mails[0].html, />Acepto recibir novedades</);
  assert.match(mails[0].html, /de otros productos del mismo creador/);
  assert.match(mails[0].text, /Acepto recibir novedades\nde otros productos del mismo creador/);
  assert.match(mails[0].text, /Hola (Ana|Beto),/);
  const token = decodeURIComponent(mails[0].html.match(/\/api\/optin\?t=([^"]+)/)[1]);
  const v = verifyToken(token, 'in', { secret: SECRET, now: START });
  assert.equal(v.ok, true);
  assert.equal(v.email, mails[0].to);
  assert.equal(JSON.parse(redis.kv.get(acctKey(mails[0].to))).optinInviteSentAt, START);
  const again = await runInvite({
    argv: ['--send', '--delay', '0'], redis, secret: SECRET, now: START + 10,
    sendMail: async mail => { mails.push(mail); return { ok: true }; }, log() {}
  });
  assert.equal(again.sent, 1);
  assert.equal(mails[1].to === mails[0].to, false);
  const third = await runInvite({
    argv: [], redis, secret: SECRET, now: START, log() {}, sendMail: async () => ({ ok: true })
  });
  assert.equal(third.count, 0);
});

test('si Resend falla no se anota el envío', async () => {
  const redis = memRedis();
  putAcct(redis.kv, 'a@b.co', { nick: 'Ana' });
  const r = await runInvite({
    argv: ['--send', '--delay', '0'], redis, secret: SECRET, now: START, log() {},
    sendMail: async () => ({ ok: false })
  });
  assert.equal(r.sent, 0);
  assert.equal(r.failed, 1);
  assert.equal(JSON.parse(redis.kv.get(acctKey('a@b.co'))).optinInviteSentAt, undefined);
  assert.equal(eligibleForInvite(JSON.parse(redis.kv.get(acctKey('a@b.co')))), true);
});

test('la casilla del juego no es obligatoria y arranca destildada', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  for (const id of ['mOptSignup', 'mOptAcct']) {
    const at = html.indexOf('id="' + id + '"');
    assert.ok(at > 0, id);
    const around = html.slice(Math.max(0, at - 120), at + 220);
    assert.match(around, /Quiero recibir novedades sobre otros productos del mismo creador\./);
    assert.doesNotMatch(around, /required|checked/);
  }
  const priv = fs.readFileSync(path.join(__dirname, '..', 'privacidad.html'), 'utf8');
  assert.match(priv, /Última actualización: 2 de diciembre de 2026/);
  assert.match(priv, /consentimiento expreso/);
  assert.match(priv, /otros productos del mismo creador/);
});
