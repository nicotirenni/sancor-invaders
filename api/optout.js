// Un clic desde el mail o la página de confirmación: deja de aceptar novedades.
const { handleConsent } = require('./_optin');
const { redis, ready, acctKey } = require('./_redis');

module.exports = (req, res) => handleConsent(req, res, { purpose: 'out', redis, ready, acctKey });
