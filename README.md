# Drones Invasores

Juego estático (`index.html`) + una función serverless para el ranking global (`api/scores.js`).

## Deploy en Vercel
1. Importar el repo en vercel.com/new (Framework: **Other**, sin build).
2. Para activar el **ranking global**: en el proyecto, *Storage* → *Create Database* → **Upstash Redis** (plan gratuito) → *Connect Project*.
   Vercel agrega las variables `KV_REST_API_URL` / `KV_REST_API_TOKEN` (o `UPSTASH_REDIS_REST_*`). Redeploy.
3. Sin eso el juego funciona igual: el ranking se guarda solo en el dispositivo de cada jugador.

La imagen para compartir el link (`og-home-v2.jpg`) usa la URL completa https://www.dronesinvasores.com (dominio propio; drones-invasores.vercel.app redirige ahí); si cambia el dominio, actualizarla en las etiquetas `og:` y `twitter:` de index.html.

## Compartir puntaje
- `/r?p=PUNTOS&r=RONDA&k=lvl|over[&q=PUESTO-TOTAL]` (`api/share.js`): página que se comparte. A las redes (X, LinkedIn, Facebook) les da título, texto e imagen con el puntaje; a las personas las redirige al juego.
- `/api/og?...` (`api/og.js`): genera esa imagen (1200x630) con `@vercel/og`, sobre `og.jpg` (fondo de las imágenes con puntaje), con las fuentes de `api/_fonts`.
- Instagram: la historia (1080x1920) se genera en el navegador y se comparte con el menú del celular.

## Cuentas y álbum
- `api/account.js`: cuentas opcionales (nombre + contraseña con scrypt) en el mismo Upstash Redis. Guardan el álbum en la nube y reservan el nombre en el ranking (`api/scores.js` rechaza con 403 un nombre con cuenta si no viene el token de su dueño).
- El álbum (9 figuritas de una sola imagen) se guarda siempre en el dispositivo; con cuenta además se sincroniza.

## Novedades de otros productos
Opcional y apagado por defecto (Ley 25.326: consentimiento libre, expreso e informado). Si la persona no acepta, el juego no cambia. La casilla está en crear cuenta y en Tu cuenta, separada de la política de privacidad. Una cuenta vieja sin el campo cuenta como que no aceptó.

- `OPTIN_SECRET`: secreto HMAC de al menos 16 caracteres para firmar `/api/optin?t=...` (alta, vence a los 30 días) y `/api/optout?t=...` (baja, vence al año). Va en Vercel y, si usás la acción de GitHub, como secreto del repo. No va en el código. Ver `.env.example`.
- `/admin` cuenta las cuentas y los opt-in con `SCAN` de `sancor:acct:*`, y baja un CSV de los mails que aceptaron (`action: export`, con la misma `ADMIN_KEY`).
- Los mails de novedades que se manden después tienen que incluir el enlace de baja. La invitación de alta usa la plantilla `emails/optin-invite` (`{nick}` y `{optin_url}`).

Simulación, sin mandar mails (solo imprime cuántas cuentas recibirían la invitación):

```
node scripts/send-optin-invite.mjs
```

Hace falta la base (`UPSTASH_REDIS_REST_URL` / `KV_REST_API_URL` y el token) en el entorno. Con `--send` manda de verdad por Resend, de a 50 (`--batch`, `0` = todas) y con 500 ms entre mails (`--delay`), y anota `optinInviteSentAt` para no repetir. Salta a quien ya aceptó, ya rechazó o ya recibió el pedido. No lo corras contra producción si no querés escribirles. También se puede disparar a mano en GitHub Actions («Invitación de opt-in»); `dry_run` sale en true.
