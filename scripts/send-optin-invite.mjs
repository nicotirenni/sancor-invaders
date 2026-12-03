// Pedido de opt-in. Sin --send solo cuenta cuentas y no manda mails.
// --test-to <email> manda una sola prueba a esa dirección (tiene prioridad sobre --send).
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { runCli } = require('./invite-lib.js');

const invoked = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invoked) {
  runCli(process.argv.slice(2)).then(code => { process.exit(code); }).catch(() => {
    console.error('No se pudo completar.');
    process.exit(1);
  });
}
