import { createServer } from "node:http";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { root } from "./harness.mjs";
// Serve only the test build and proxy calls to a disposable database.
export async function uiServer(env) {
  const folder = path.join(root, "apps/desktop/dist-test");
  const types = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript",
    ".css": "text/css",
    ".png": "image/png",
    ".svg": "image/svg+xml",
  };
  let origin;
  const server = createServer(async (req, res) => {
    try {
      if (req.headers.host !== origin.slice(7)) throw Error("Invalid host");
      if (req.url === "/test/events" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
        const signal = () => res.write("data: changed\n\n");
        env.changes.on("changed", signal);
        res.on("close", () => env.changes.off("changed", signal));
        signal();
        return;
      }
      if (req.url === "/test/admin" && req.method === "POST" && req.headers.origin === origin) {
        let body = "";
        for await (const chunk of req) body += chunk;
        const { type, ...params } = JSON.parse(body);
        const answer = await env.admin(type, params);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(answer));
        return;
      }
      const url = new URL(req.url, origin);
      const file = path.resolve(folder, "." + (url.pathname === "/" ? "/index.html" : url.pathname));
      if (!file.startsWith(folder + "/") || !types[path.extname(file)]) throw Error("Invalid asset");
      const data = await readFile(file);
      res.setHeader("Content-Type", types[path.extname(file)]);
      res.end(data);
    } catch (e) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = "http://127.0.0.1:" + server.address().port;
  return { origin, close: () => server.close() };
}
