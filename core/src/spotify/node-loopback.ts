import { createServer, type Server } from "node:http";
import type { LoopbackListener } from "./auth.js";

/** Node implementation of the loopback redirect receiver (CLI tools, tests). */
export class NodeLoopbackListener implements LoopbackListener {
  private server: Server | null = null;
  private resolveUrl!: (u: string) => void;
  private readonly received: Promise<string>;

  private constructor(readonly port: number, readonly path: string) {
    this.received = new Promise((r) => (this.resolveUrl = r));
  }

  static async start(port: number, path = "/callback"): Promise<NodeLoopbackListener> {
    const l = new NodeLoopbackListener(port, path);
    l.server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      if (url.pathname !== path) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>Signed in</title><p>You can close this tab and return to the app.</p>");
      l.resolveUrl(url.toString());
    });
    await new Promise<void>((resolve, reject) => {
      l.server!.once("error", reject);
      l.server!.listen(port, "127.0.0.1", () => resolve());
    });
    return l;
  }

  waitForRedirect(timeoutMs: number): Promise<string> {
    return Promise.race([
      this.received,
      new Promise<string>((_, reject) => setTimeout(() => reject(new Error("Timed out waiting for Spotify sign-in")), timeoutMs).unref()),
    ]);
  }

  async close(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((r) => this.server!.close(() => r()));
    this.server = null;
  }
}
