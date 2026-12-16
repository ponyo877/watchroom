import { handleApi } from "./api";
import { HttpError } from "./http";
import { Store } from "./store";

export { Store };

const CORS = {
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "access-control-allow-headers": "Accept, Authorization, Content-Type, X-User-Id, X-Requested-With",
  "access-control-allow-credentials": "true",
};
const SECURITY = { "x-frame-options": "SAMEORIGIN", "x-content-type-options": "nosniff" };

async function api(request: Request, env: Env): Promise<Response> {
  let res: Response;
  if (request.method === "OPTIONS") {
    res = new Response(null, { status: 204, headers: { "access-control-max-age": "86400" } });
  } else {
    try {
      res = await handleApi(request, env);
    } catch (e) {
      if (!(e instanceof HttpError)) {
        console.error(JSON.stringify({ event: "api_error", path: new URL(request.url).pathname, error: e instanceof Error ? e.stack : String(e) }));
      }
      res = (e instanceof HttpError ? e : new HttpError(500, "Internal Server Error")).toResponse();
    }
  }
  const headers = { ...SECURITY, ...CORS, "access-control-allow-origin": request.headers.get("origin") || "*" };
  for (const [k, v] of Object.entries(headers)) res.headers.set(k, v);
  return res;
}

export default {
  // 実在する静的ファイルは Worker を通らずに配信される。ここに来るのは API と、ファイルに一致しなかったものだけ
  async fetch(request, env): Promise<Response> {
    const { pathname, origin } = new URL(request.url);
    if (pathname.startsWith("/api/")) return api(request, env);
    if (pathname === "/health") return new Response("healthy\n", { headers: { "content-type": "text/plain", ...SECURITY } });
    if (pathname === "/en") return new Response(null, { status: 301, headers: { location: "/en/", ...SECURITY } });
    if (pathname.startsWith("/assets/")) return new Response("Not Found", { status: 404, headers: SECURITY });
    return env.ASSETS.fetch(new Request(origin + (pathname === "/en/" ? "/en/index.html" : "/index.html"), { headers: request.headers }));
  },
} satisfies ExportedHandler<Env>;
