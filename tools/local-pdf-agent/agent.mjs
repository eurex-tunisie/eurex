/**
 * Eurex Local PDF Agent (prototype)
 * - Local only: 127.0.0.1
 * - Opens/serves PDFs from an allowed root (default: Z:\LOGAWIN)
 * - No cloud upload. No free disk access.
 *
 * Usage:
 *   node tools/local-pdf-agent/agent.mjs
 *   node tools/local-pdf-agent/agent.mjs --config tools/local-pdf-agent/config.json
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadConfig() {
  const args = process.argv.slice(2);
  const cfgIdx = args.indexOf('--config');
  const cfgPath = cfgIdx >= 0 ? args[cfgIdx + 1] : path.join(__dirname, 'config.json');
  let fileCfg = {};
  if (cfgPath && fs.existsSync(cfgPath)) {
    fileCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    console.log('[agent] config:', cfgPath);
  } else {
    console.log('[agent] config: defaults (no config file found)');
  }
  const cfg = {
    host: '127.0.0.1',
    port: Number(fileCfg.port || 17890),
    allowedRoot: fileCfg.allowedRoot || 'Z:\\LOGAWIN',
    // Shared secret used to sign requests from Eurex. Change it.
    sharedSecret: fileCfg.sharedSecret || 'CHANGE_ME_EUREX_LOCAL_PDF_SECRET',
    // Allowed Origin prefixes for navigation/referrer check (defense-in-depth).
    allowedOrigins: fileCfg.allowedOrigins || [
      'https://eurex-tunisie.github.io',
      'http://localhost',
      'http://127.0.0.1'
    ],
    tokenTtlSeconds: Number(fileCfg.tokenTtlSeconds || 120)
  };
  cfg.allowedRoot = path.resolve(cfg.allowedRoot);
  return cfg;
}

const cfg = loadConfig();

function safeEqual(a, b) {
  const aa = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (aa.length !== bb.length) return false;
  return crypto.timingSafeEqual(aa, bb);
}

function signPath(filePath, exp, secret) {
  return crypto.createHmac('sha256', secret).update(`${filePath}|${exp}`).digest('hex');
}

function isAllowedOrigin(req) {
  const origin = String(req.headers.origin || '');
  const referer = String(req.headers.referer || '');
  const value = origin || referer;
  if (!value) return true; // direct navigation/bookmark; token still required
  return cfg.allowedOrigins.some(o => value.startsWith(o));
}

function isPathAllowed(requestedPath) {
  if (!requestedPath) return { ok: false, reason: 'Chemin manquant' };
  // Only absolute Windows or UNC paths.
  const abs = path.resolve(requestedPath);
  const root = cfg.allowedRoot.toLowerCase();
  const target = abs.toLowerCase();
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
  if (target !== root && !target.startsWith(rootWithSep)) {
    return { ok: false, reason: 'Chemin hors dossier autorisé' };
  }
  if (path.extname(abs).toLowerCase() !== '.pdf') {
    return { ok: false, reason: 'Seuls les fichiers PDF sont autorisés' };
  }
  return { ok: true, abs };
}

// Meme restriction de racine, mais sans exigence d'extension .pdf : sert a
// ouvrir un DOSSIER (ex. Z:\LOGAWIN\EXERCICE\2) ou un document dans
// l'Explorateur Windows. Le chemin doit simplement exister.
function isEntryAllowed(requestedPath) {
  if (!requestedPath) return { ok: false, reason: 'Chemin manquant' };
  const abs = path.resolve(requestedPath);
  const root = cfg.allowedRoot.toLowerCase();
  const target = abs.toLowerCase();
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
  if (target !== root && !target.startsWith(rootWithSep)) {
    return { ok: false, reason: 'Chemin hors dossier autorisé' };
  }
  if (!fs.existsSync(abs)) return { ok: false, reason: 'Dossier ou fichier introuvable' };
  return { ok: true, abs };
}

function send(res, status, body, headers = {}) {
  const buf = Buffer.from(body);
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': buf.length,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    ...headers
  });
  res.end(buf);
}

function sendHtml(res, status, html) {
  const buf = Buffer.from(html);
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': buf.length,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store'
  });
  res.end(buf);
}

const server = http.createServer((req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${cfg.host}:${cfg.port}`);

    if (req.method === 'GET' && url.pathname === '/health') {
      return send(res, 200, JSON.stringify({ ok: true, service: 'eurex-local-pdf-agent', root: cfg.allowedRoot }), {
        'Content-Type': 'application/json; charset=utf-8'
      });
    }

    if (req.method === 'GET' && url.pathname === '/view') {
      if (!isAllowedOrigin(req)) return send(res, 403, 'Origine non autorisée');

      const requestedPath = url.searchParams.get('path') || '';
      const token = url.searchParams.get('token') || '';
      const exp = Number(url.searchParams.get('exp') || '0');

      if (!token || !exp) return send(res, 400, 'Paramètres manquants (path, token, exp)');
      if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return send(res, 403, 'Lien expiré');

      const check = isPathAllowed(requestedPath);
      if (!check.ok) return send(res, 403, check.reason);

      const expected = signPath(check.abs, exp, cfg.sharedSecret);
      if (!safeEqual(token, expected)) return send(res, 403, 'Signature invalide');

      if (!fs.existsSync(check.abs) || !fs.statSync(check.abs).isFile()) {
        return send(res, 404, 'Fichier PDF introuvable');
      }

      const stat = fs.statSync(check.abs);
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Length': stat.size,
        'Content-Disposition': 'inline; filename="' + path.basename(check.abs).replace(/"/g, '') + '"',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store'
      });
      fs.createReadStream(check.abs).pipe(res);
      return;
    }

    // Ouvre un dossier (ou selectionne un fichier) dans l'Explorateur Windows.
    // Un navigateur ne peut pas ouvrir Z:\ directement : c'est ce point de
    // sortie, execute sur le PC du cabinet, qui le fait a la place.
    // Securite : origine allow-listee + chemin contenu dans allowedRoot.
    if ((req.method === 'GET' || req.method === 'POST') && url.pathname === '/open') {
      if (!isAllowedOrigin(req)) return send(res, 403, 'Origine non autorisée');

      const requestedPath = url.searchParams.get('path') || '';
      const check = isEntryAllowed(requestedPath);
      if (!check.ok) return send(res, 403, check.reason);

      // execFile (pas exec) : le chemin passe en argument, jamais dans un
      // shell, donc pas d'injection de commande possible.
      execFile('explorer.exe', [check.abs], { windowsHide: true }, (err) => {
        // explorer.exe rend souvent un code non nul meme en reussite : on
        // n'interprete pas l'exit code, seulement un echec de lancement.
        if (err && err.code === 'ENOENT') {
          console.error('[agent] explorer.exe introuvable', err.message);
        }
      });

      return send(res, 200, JSON.stringify({ ok: true, opened: check.abs }), {
        'Content-Type': 'application/json; charset=utf-8'
      });
    }

    // Helpful index page (local only)
    if (req.method === 'GET' && url.pathname === '/') {
      return sendHtml(res, 200, `<!doctype html><meta charset="utf-8"><title>Eurex Local PDF Agent</title>
      <body style="font-family:system-ui;padding:24px;max-width:760px">
      <h2>Eurex Local PDF Agent</h2>
      <p>Agent local actif. Dossier autorisé: <code>${cfg.allowedRoot}</code></p>
      <p>Endpoints: <code>/health</code>, <code>/open?path=...</code>, <code>/view?path=...&amp;token=...&amp;exp=...</code></p>
      <p>Ce service n'expose que le dossier autorisé et uniquement les PDF.</p>
      </body>`);
    }

    return send(res, 404, 'Not found');
  } catch (e) {
    console.error('[agent] error', e);
    return send(res, 500, 'Erreur interne');
  }
});

server.listen(cfg.port, cfg.host, () => {
  console.log(`[agent] Eurex Local PDF Agent listening on http://${cfg.host}:${cfg.port}`);
  console.log(`[agent] Allowed root: ${cfg.allowedRoot}`);
  console.log(`[agent] Allowed origins: ${cfg.allowedOrigins.join(', ')}`);
});
