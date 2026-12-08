import type { LoopbackListener, SecretStore } from "./auth.js";

/**
 * Desktop glue. These take the Tauri functions as arguments so this package
 * has no hard dependency on Tauri JS packages; the app passes them in.
 * NOT yet exercised in a running Tauri app (no Tauri shell exists yet);
 * docs/tauri-integration.md has the matching Rust side.
 */

type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

/**
 * Refresh token in Windows Credential Manager, through the three Rust
 * commands in docs/tauri-integration.md (keyring crate).
 *   import { invoke } from "@tauri-apps/api/core";
 *   const secrets = new TauriSecretStore(invoke);
 */
export class TauriSecretStore implements SecretStore {
  constructor(private readonly invoke: Invoke) {}
  get(key: string) {
    return this.invoke<string | null>("secret_get", { key });
  }
  async set(key: string, value: string) {
    await this.invoke("secret_set", { key, value });
  }
  async delete(key: string) {
    await this.invoke("secret_delete", { key });
  }
}

/**
 * Loopback receiver backed by tauri-plugin-oauth (FabianLars), which runs a
 * tiny HTTP server on 127.0.0.1 from Rust.
 *   import { start, cancel, onUrl } from "@fabianlars/tauri-plugin-oauth";
 *   const l = await TauriOAuthListener.start({ start, cancel, onUrl }, 43821);
 * The port must equal the one in the redirect URI registered on Spotify's
 * dashboard (http://127.0.0.1:43821/callback).
 */
export class TauriOAuthListener implements LoopbackListener {
  private url: Promise<string>;
  private unlisten: (() => void) | null = null;

  private constructor(
    private readonly api: OAuthPluginApi,
    readonly port: number,
  ) {
    this.url = new Promise((resolve) => {
      void api.onUrl((u) => resolve(u)).then((un) => (this.unlisten = un));
    });
  }

  static async start(api: OAuthPluginApi, port: number): Promise<TauriOAuthListener> {
    const actual = await api.start({ ports: [port], response: "Signed in. You can close this tab and return to the app." });
    return new TauriOAuthListener(api, actual);
  }

  waitForRedirect(timeoutMs: number): Promise<string> {
    return Promise.race([
      this.url,
      new Promise<string>((_, reject) => setTimeout(() => reject(new Error("Timed out waiting for Spotify sign-in")), timeoutMs)),
    ]);
  }

  async close(): Promise<void> {
    this.unlisten?.();
    await this.api.cancel(this.port).catch(() => {});
  }
}

export interface OAuthPluginApi {
  start(config?: { ports?: number[]; response?: string }): Promise<number>;
  cancel(port: number): Promise<void>;
  onUrl(cb: (url: string) => void): Promise<() => void>;
}
