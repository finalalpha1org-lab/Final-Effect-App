export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/download/Final-Effect-3D-Standalone.html" || url.pathname === "/Final-Effect-3D-Standalone.html") {
      return new Response("Standalone download has been retired.", { status: 410, headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" } });
    }
    const assetResponse = await env.ASSETS.fetch(request);
    if (assetResponse.status !== 404) return assetResponse;

    const method = request.method.toUpperCase();
    const acceptsHtml = request.headers.get("accept")?.includes("text/html");
    if ((method === "GET" || method === "HEAD") && acceptsHtml) {
      return env.ASSETS.fetch(new URL("/index.html", request.url));
    }

    return assetResponse;
  },
};
