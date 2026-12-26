import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const routes = new Map([
  ["/", { file: path.join(rootDir, "preview", "index.html"), type: "text/html; charset=utf-8" }],
  ["/styles.css", { file: path.join(rootDir, "styles.css"), type: "text/css; charset=utf-8" }],
]);
const host = process.env.HOST || "0.0.0.0";
const port = Number(process.env.PORT || 5173);

function send(res, status, headers, body = "") {
  res.writeHead(status, headers);
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    send(res, 405, { Allow: "GET, HEAD" }, "Method Not Allowed\n");
    return;
  }

  let pathname;
  try {
    pathname = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`).pathname;
  } catch {
    send(res, 400, { "Content-Type": "text/plain; charset=utf-8" }, "Bad Request\n");
    return;
  }

  const route = routes.get(pathname);
  if (!route) {
    send(res, 404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }, "Not Found\n");
    return;
  }

  try {
    const body = await readFile(route.file);
    const headers = {
      "Content-Type": route.type,
      "Content-Length": body.byteLength,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'",
    };
    res.writeHead(200, headers);
    if (req.method === "HEAD") res.end();
    else res.end(body);
  } catch (error) {
    console.error(`preview read failed for ${pathname}:`, error);
    send(res, 500, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }, "Preview file unavailable\n");
  }
});

server.on("error", (error) => {
  console.error(`preview server failed on ${host}:${port}:`, error.message);
  process.exitCode = 1;
});

server.listen(port, host, () => {
  process.stdout.write(`GlossTrail visual preview: http://${host}:${port}/\n`);
  process.stdout.write("Static fixture only. Obsidian runtime is not loaded.\n");
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => server.close(() => process.exit(0)));
}
