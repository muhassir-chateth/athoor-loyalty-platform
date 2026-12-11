/**
 * Shopify Admin API token manager — same-organisation client-credentials grant.
 *
 * The client-credentials grant issues 24-hour tokens (expires_in: 86399).
 * This module caches the token and renews it transparently before expiry so the
 * service never needs a manual redeploy to rotate the token.
 *
 * Usage: replace static `config.shopify.adminApiToken` reads with
 * `await tokenManager.getToken()` where the caller can handle async.
 * For the initial boot (before the first request), call `tokenManager.prime()`
 * in `main()` to warm the cache; subsequent renewals happen in the background.
 *
 * Required env vars:
 *   SHOPIFY_ADMIN_API_TOKEN   — initial static token (Render secret binding).
 *                               Used as the seed; the manager replaces it on
 *                               first expiry. Remove this var once the manager
 *                               is verified in production.
 *   SHOPIFY_CLIENT_ID         — app client ID (public, safe to commit).
 *   SHOPIFY_CLIENT_SECRET     — app client secret (Render secret binding).
 *   SHOPIFY_SHOP_DOMAIN       — the myshopify.com domain.
 *
 * When SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET are absent the manager
 * falls back to the static SHOPIFY_ADMIN_API_TOKEN; in this mode tokens
 * expire after 24 hours and no automatic renewal occurs.
 */

import { readFileSync } from "node:fs";

export interface TokenManagerConfig {
  shopDomain: string;
  clientId?: string;
  clientSecret?: string;
  /** Initial static token used as seed before the first automatic renewal. */
  staticToken?: string;
}

interface TokenEntry {
  accessToken: string;
  expiresAt: number;   // ms since epoch
  renewAt: number;     // ms since epoch — renew this many ms before expiry
}

/** Renew 15–30 min before expiry (random to avoid thundering-herd in multi-instance). */
const RENEW_BEFORE_MS = (15 + Math.random() * 15) * 60 * 1000;

export class ShopifyTokenManager {
  private entry: TokenEntry | null = null;
  private inflight: Promise<string> | null = null;
  private renewTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly cfg: TokenManagerConfig) {
    if (cfg.staticToken) {
      // Treat the static token as already-cached with ZERO safe window:
      // renewAt = now so the first getToken() with client credentials immediately
      // schedules a background refresh. The token is still valid for the first
      // request (expiresAt 24h), but we don't assume it's freshly minted.
      const now = Date.now();
      this.entry = {
        accessToken: cfg.staticToken,
        expiresAt: now + 24 * 3600 * 1000, // conservative upper bound
        renewAt: now,                        // renew immediately on first use
      };
    }
  }

  /**
   * Returns a valid access token, renewing silently if near expiry.
   * Concurrent callers share a single in-flight renewal promise so only
   * one HTTP request is made at a time.
   */
  async getToken(): Promise<string> {
    const now = Date.now();
    if (this.entry && now < this.entry.expiresAt) {
      // Schedule a single background renewal if past the renewAt threshold
      if (now >= this.entry.renewAt) {
        if (!this.inflight) {
          this.inflight = this.mint()
            .then(t => { this.inflight = null; return t; })
            .catch(e => {
              process.stderr.write(`[tokenManager] Background renewal failed: ${e.message}\n`);
              this.inflight = null;
              return this.entry!.accessToken;
            });
        }
      }
      return this.entry.accessToken;
    }
    // Token expired or absent — synchronous renewal; deduplicate concurrent callers
    if (this.inflight) return this.inflight;
    this.inflight = this.mint().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  /** Mint a new token from Shopify's client-credentials endpoint. */
  async mint(): Promise<string> {
    const { clientId, clientSecret, shopDomain } = this.cfg;
    if (!clientId || !clientSecret) {
      // No renewal credentials — return static token or throw
      if (this.entry) return this.entry.accessToken;
      throw new Error(
        "SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET are required for automatic token renewal.",
      );
    }

    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
    });

    const resp = await fetch(
      `https://${shopDomain}/admin/oauth/access_token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json" },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      },
    );

    const payload = await resp.json().catch(() => null) as Record<string, unknown> | null;
    if (!resp.ok || typeof payload?.access_token !== "string") {
      throw new Error(
        `Shopify token renewal failed: HTTP ${resp.status} ${JSON.stringify(payload).slice(0, 120)}`,
      );
    }

    const expiresIn = typeof payload.expires_in === "number" ? payload.expires_in : 86399;
    const now = Date.now();
    this.entry = {
      accessToken: payload.access_token as string,
      expiresAt: now + expiresIn * 1000,
      renewAt: now + (expiresIn * 1000 - RENEW_BEFORE_MS),
    };

    process.stderr.write(
      `[tokenManager] Token renewed, expires in ${Math.round(expiresIn / 3600)}h\n`,
    );

    return this.entry.accessToken;
  }

  /**
   * Reactive renewal after Shopify rejected `rejected` with HTTP 401 (expired or
   * revoked token, e.g. after an app reinstall). If another caller already
   * replaced the token, that token is returned without a second mint. Concurrent
   * callers share one in-flight mint. Throws if no client credentials exist.
   */
  async refreshAfterRejection(rejected: string): Promise<string> {
    if (!this.cfg.clientId || !this.cfg.clientSecret) {
      throw new Error("Cannot renew rejected Shopify token: SHOPIFY_CLIENT_ID/SECRET not set.");
    }
    // Let any renewal already in flight finish, then see whether it replaced the token.
    if (this.inflight) await this.inflight.catch(() => undefined);
    if (this.entry && this.entry.accessToken !== rejected) return this.entry.accessToken;
    // Still the rejected token: mint a new one (shared by concurrent callers).
    if (!this.inflight) this.inflight = this.mint().finally(() => { this.inflight = null; });
    const fresh = await this.inflight;
    if (fresh === rejected) throw new Error("Shopify token renewal returned the rejected token.");
    return fresh;
  }
  /** Warm the cache at startup without blocking the event loop. */
  async prime(): Promise<void> {
    if (!this.cfg.clientId || !this.cfg.clientSecret) return; // static mode
    if (this.entry && Date.now() < this.entry.renewAt) return; // already fresh
    await this.mint();
  }

  get currentToken(): string | undefined {
    return this.entry?.accessToken;
  }
}

/**
 * Singleton factory — call once from `main()`, pass result to buildApp deps.
 */
export function createTokenManager(env: NodeJS.ProcessEnv): ShopifyTokenManager {
  return new ShopifyTokenManager({
    shopDomain:    env.SHOPIFY_SHOP_DOMAIN ?? "myathoorlondon.myshopify.com",
    clientId:      env.SHOPIFY_CLIENT_ID,
    clientSecret:  env.SHOPIFY_CLIENT_SECRET,
    staticToken:   env.SHOPIFY_ADMIN_API_TOKEN,
  });
}
