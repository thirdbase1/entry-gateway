// Cloudflare Workers entry point for the Entry Gateway.
//
// The gateway itself is the existing Express app in server.js (unchanged
// routes/contract). Cloudflare's nodejs_compat + the cloudflare:node worker
// runtime let that Node HTTP server run inside a Worker: `httpServerHandler`
// translates Worker fetch events into Node req/res pairs, so SSE streaming,
// Express middleware, and `res.write()` backpressure all keep working.
//
// server.js detects the Worker runtime (RUNTIME=cloudflare, set in
// wrangler.jsonc) and skips the parts that are meaningless/unsafe on Workers:
// the undici connection pool, top-level model discovery + its setInterval,
// and app.listen/SIGTERM handling. This file owns the listen + export.
import { httpServerHandler } from "cloudflare:node";
import { waitUntil } from "cloudflare:workers";
import app, { installCloudflareWaitUntil } from "./server.js";

installCloudflareWaitUntil(waitUntil);

const PORT = 8787;
// cloudflare:node routes by port number as a key, not a real socket.
app.listen(PORT, () => {
  console.log(`Entry Gateway (Cloudflare Worker) listening on :${PORT}`);
});

export default httpServerHandler({ port: PORT });
