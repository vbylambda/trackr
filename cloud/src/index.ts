// Cloudflare Worker entry point. All logic is in app.ts so tests can drive it.
import { handleRequest, handleScheduled, type Env } from "./app.js";

interface ExecutionContext {
  waitUntil(p: Promise<unknown>): void;
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
  scheduled(_controller: unknown, env: Env, ctx: ExecutionContext): void {
    ctx.waitUntil(handleScheduled(env));
  },
};
