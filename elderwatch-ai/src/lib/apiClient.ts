import { createDemoApi } from "./demoApi";

// Created only in a visitor's browser, never in SSR or an API handler.
let demoApi: ReturnType<typeof createDemoApi> | undefined;

export function apiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (typeof window !== "undefined" && /^\/app\/?$/.test(window.location?.pathname ?? "")) {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.origin);
    if (url.origin === window.location.origin && url.pathname.startsWith("/api/")) {
      demoApi ??= createDemoApi();
      return demoApi(input, init);
    }
  }
  return globalThis.fetch(input, init);
}
