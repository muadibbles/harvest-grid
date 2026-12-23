import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.K_SERVICE ? "0.0.0.0" : "127.0.0.1";

const ROUTES = {
  "/": { file: path.join(__dirname, "index.html"), type: "text/html; charset=utf-8", cache: "no-cache" },
  "/index.html": { file: path.join(__dirname, "index.html"), type: "text/html; charset=utf-8", cache: "no-cache" },
  "/cloud-sync.js": { file: path.join(__dirname, "public", "cloud-sync.js"), type: "application/javascript; charset=utf-8", cache: "no-cache" },
  "/HANDBOOK.md": { file: path.join(__dirname, "HANDBOOK.md"), type: "text/markdown; charset=utf-8", cache: "public, max-age=300" }
};

const server = http.createServer((req, res) => {
  const urlPath = (req.url || "/").split("?")[0];

  if (urlPath === "/healthz") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  const route = ROUTES[urlPath];
  if (!route) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }

  fs.readFile(route.file, (err, content) => {
    if (err) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Failed to load resource");
      return;
    }
    res.writeHead(200, {
      "Content-Type": route.type,
      "Cache-Control": route.cache,
      "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
      "X-Content-Type-Options": "nosniff"
    });
    res.end(content);
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Harvest Grid listening at http://localhost:${PORT}`);
});
