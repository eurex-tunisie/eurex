// Minimal HTTPS static server for the add-in (localhost only).
// Excel requires HTTPS for add-in resources; office-addin-dev-certs provides the
// trusted dev certificate this server reads.
import { createServer } from "node:https";
import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const { getHttpsServerOptions } = await import("office-addin-dev-certs");

const root = join(dirname(fileURLToPath(import.meta.url)), "dist");
const PORT = Number(process.env.PORT || 3000);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".map": "application/json",
};

const httpsOptions = await getHttpsServerOptions();
const server = createServer(httpsOptions, (req, res) => {
  const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
  const rel = normalize(urlPath).replace(/^([/\\])+/, "");
  let file = join(root, rel);
  if (!file.startsWith(root)) {
    res.writeHead(403).end("forbidden");
    return;
  }
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
  if (!existsSync(file)) {
    res.writeHead(404).end("not found");
    return;
  }
  res.writeHead(200, { "Content-Type": MIME[extname(file)] || "application/octet-stream" });
  createReadStream(file).pipe(res);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[serve] https://localhost:${PORT} -> ${root}`);
});
server.on("error", (err) => {
  console.error("[serve] failed:", err.message);
  process.exit(1);
});
