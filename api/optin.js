// Un clic desde el mail: acepta novedades de otros productos del mismo creador.
const { handleConsent } = require('./_optin');
const { redis, ready, acctKey } = require('./_redis');

module.exports = (req, res) => handleConsent(req, res, { purpose: 'in', redis, ready, acctKey });
