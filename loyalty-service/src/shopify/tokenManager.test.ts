import { describe, it, expect, vi, beforeEach } from "vitest";
import { ShopifyTokenManager } from "./tokenManager.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeFetch(token: string, expiresIn = 86399) {
  return vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ access_token: token, expires_in: expiresIn }),
  });
}

function makeFailFetch(status = 401) {
  return vi.fn().mockResolvedValue({
    ok: false,
    status,
    json: async () => ({ error: "unauthorized" }),
  });
}

// Override global fetch inside each test
let globalFetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => { globalFetchMock = vi.fn(); (global as unknown as { fetch: typeof vi.fn }).fetch = globalFetchMock; });

// ---------------------------------------------------------------------------
// 1. Static-token (no credentials) mode
// ---------------------------------------------------------------------------

describe("static-token mode (no SHOPIFY_CLIENT_ID/SECRET)", () => {
  it("returns the seed token immediately", async () => {
    const mgr = new ShopifyTokenManager({ shopDomain: "s.myshopify.com", staticToken: "seed_tok" });
    expect(await mgr.getToken()).toBe("seed_tok");
    expect(globalFetchMock).not.toHaveBeenCalled();
  });

  it("throws when no seed and no credentials", async () => {
    const mgr = new ShopifyTokenManager({ shopDomain: "s.myshopify.com" });
    await expect(mgr.getToken()).rejects.toThrow(/SHOPIFY_CLIENT_ID/);
  });
});

// ---------------------------------------------------------------------------
// 2. Auto-renewal path (credentials present)
// ---------------------------------------------------------------------------

describe("auto-renewal with credentials", () => {
  it("mints a fresh token on first call", async () => {
    globalFetchMock = makeFetch("tok_v1");
    global.fetch = globalFetchMock as unknown as typeof fetch;
    const mgr = new ShopifyTokenManager({ shopDomain: "s.myshopify.com", clientId: "cid", clientSecret: "csec" });
    expect(await mgr.getToken()).toBe("tok_v1");
    expect(globalFetchMock).toHaveBeenCalledOnce();
  });

  it("caches token and does not call fetch again within window", async () => {
    globalFetchMock = makeFetch("tok_v1", 86399);
    global.fetch = globalFetchMock as unknown as typeof fetch;
    const mgr = new ShopifyTokenManager({ shopDomain: "s.myshopify.com", clientId: "cid", clientSecret: "csec" });
    await mgr.getToken();
    await mgr.getToken();
    await mgr.getToken();
    expect(globalFetchMock).toHaveBeenCalledOnce();
  });

  it("renews synchronously when token is expired", async () => {
    // First call returns tok_v1; second returns tok_v2
    globalFetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ access_token: "tok_v1", expires_in: 0 }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ access_token: "tok_v2", expires_in: 86399 }) });
    global.fetch = globalFetchMock as unknown as typeof fetch;
    const mgr = new ShopifyTokenManager({ shopDomain: "s.myshopify.com", clientId: "cid", clientSecret: "csec" });
    const t1 = await mgr.getToken(); // mints v1 (expires immediately)
    const t2 = await mgr.getToken(); // v1 expired → mints v2
    expect(t1).toBe("tok_v1");
    expect(t2).toBe("tok_v2");
    expect(globalFetchMock).toHaveBeenCalledTimes(2);
  });

  it("deduplates concurrent renewal requests (single in-flight)", async () => {
    let resolveFirstMint: (v: string) => void;
    const firstMintP = new Promise<string>(res => { resolveFirstMint = res; });
    globalFetchMock = vi.fn()
      .mockReturnValueOnce(firstMintP.then(tok => ({ ok: true, json: async () => ({ access_token: tok, expires_in: 86399 }) })))
      .mockResolvedValue({ ok: true, json: async () => ({ access_token: "should_not_reach", expires_in: 86399 }) });
    global.fetch = globalFetchMock as unknown as typeof fetch;
    const mgr = new ShopifyTokenManager({ shopDomain: "s.myshopify.com", clientId: "cid", clientSecret: "csec" });
    // Fire three concurrent getToken() — all should await the same in-flight promise
    const p1 = mgr.getToken();
    const p2 = mgr.getToken();
    const p3 = mgr.getToken();
    resolveFirstMint!("tok_concurrent");
    const [t1, t2, t3] = await Promise.all([p1, p2, p3]);
    expect(t1).toBe("tok_concurrent");
    expect(t2).toBe("tok_concurrent");
    expect(t3).toBe("tok_concurrent");
    // Exactly ONE network call despite three concurrent requests
    expect(globalFetchMock).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// 3. Static seed + credentials → renewal fires before expiry
// ---------------------------------------------------------------------------

describe("static seed with renewal credentials", () => {
  it("seed token is served immediately without a network call", async () => {
    globalFetchMock = makeFetch("tok_renewed");
    global.fetch = globalFetchMock as unknown as typeof fetch;
    const mgr = new ShopifyTokenManager({
      shopDomain: "s.myshopify.com",
      clientId: "cid",
      clientSecret: "csec",
      staticToken: "seed_tok",
    });
    // First getToken: renewAt=now so background renewal fires, but seed is returned
    const tok = await mgr.getToken();
    expect(tok).toBe("seed_tok");
  });

  it("background renewal replaces seed before explicit expiry", async () => {
    globalFetchMock = makeFetch("tok_renewed");
    global.fetch = globalFetchMock as unknown as typeof fetch;
    const mgr = new ShopifyTokenManager({
      shopDomain: "s.myshopify.com",
      clientId: "cid",
      clientSecret: "csec",
      staticToken: "seed_tok",
    });
    // Trigger first getToken (fires background renewal)
    await mgr.getToken();
    // Allow microtasks to settle
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    // After background renewal completes, next call returns fresh token
    const tok2 = await mgr.getToken();
    expect(tok2).toBe("tok_renewed");
  });
});

// ---------------------------------------------------------------------------
// 4. Renewal failure handling
// ---------------------------------------------------------------------------

describe("renewal failure", () => {
  it("throws on first getToken when no seed and renewal fails", async () => {
    globalFetchMock = makeFailFetch(401);
    global.fetch = globalFetchMock as unknown as typeof fetch;
    const mgr = new ShopifyTokenManager({ shopDomain: "s.myshopify.com", clientId: "cid", clientSecret: "wrong" });
    await expect(mgr.getToken()).rejects.toThrow(/renewal failed/);
  });

  it("background renewal failure logs but seed token still served", async () => {
    globalFetchMock = makeFailFetch(401);
    global.fetch = globalFetchMock as unknown as typeof fetch;
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const mgr = new ShopifyTokenManager({
      shopDomain: "s.myshopify.com",
      clientId: "cid",
      clientSecret: "wrong",
      staticToken: "seed_valid",
    });
    const tok = await mgr.getToken();
    expect(tok).toBe("seed_valid"); // seed returned immediately
    // Allow background renewal to settle and fail
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    stderrSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// 5. ShopifyGraphqlTransport accepts token getter
// ---------------------------------------------------------------------------

describe("ShopifyGraphqlTransport with token getter", () => {
  it("calls token getter on each request", async () => {
    const { ShopifyGraphqlTransport } = await import("./graphqlClient.js");
    let callCount = 0;
    const getter = async () => { callCount++; return "dyn_tok_" + callCount; };
    const transport = new ShopifyGraphqlTransport("shop.myshopify.com", getter, async (_url, init) => {
      // Verify the token matches the call count
      const sentToken = (init.headers as Record<string, string>)["X-Shopify-Access-Token"];
      expect(sentToken).toBe("dyn_tok_" + callCount);
      return {
        ok: true, status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify({ data: { result: true } }),
      };
    });
    await transport.request("{ result }", {});
    await transport.request("{ result }", {});
    expect(callCount).toBe(2); // getter called once per request
  });
});

// ---------------------------------------------------------------------------
// 6. Isolated expired-token recovery (stale seed rejected by Shopify with 401)
// ---------------------------------------------------------------------------
describe("expired-token recovery through the transport", () => {
  async function setup(mintFetch: ReturnType<typeof vi.fn>) {
    const { ShopifyGraphqlTransport } = await import("./graphqlClient.js");
    (global as unknown as { fetch: unknown }).fetch = mintFetch;
    const mgr = new ShopifyTokenManager({
      shopDomain: "shop.myshopify.com", clientId: "id", clientSecret: "sec", staticToken: "stale_seed",
    });
    const getter = Object.assign(() => mgr.getToken(), {
      refreshAfterRejection: (t: string) => mgr.refreshAfterRejection(t),
    });
    const sent: string[] = [];
    const transport = new ShopifyGraphqlTransport("shop.myshopify.com", getter, async (_u, init) => {
      const tok = (init.headers as Record<string, string>)["X-Shopify-Access-Token"];
      sent.push(tok);
      const ok = tok === "fresh_tok";
      return {
        ok, status: ok ? 200 : 401, headers: { get: () => null },
        text: async () => JSON.stringify(ok ? { data: { result: true } } : { errors: "bad token" }),
      };
    });
    return { transport, sent };
  }

  it("renews once on 401 from a stale seed and retries successfully", async () => {
    const mint = makeFetch("fresh_tok");
    const { transport, sent } = await setup(mint);
    await expect(transport.request("{ result }", {})).resolves.toEqual({ result: true });
    expect(sent[0]).toBe("stale_seed");
    expect(sent[sent.length - 1]).toBe("fresh_tok");
    await transport.request("{ result }", {});
    expect(sent[sent.length - 1]).toBe("fresh_tok"); // later calls use the renewed token
  });

  it("concurrent requests with a stale seed share a bounded number of mints", async () => {
    const mint = makeFetch("fresh_tok");
    const { transport } = await setup(mint);
    await Promise.all(Array.from({ length: 8 }, () => transport.request("{ result }", {})));
    expect(mint.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it("fails cleanly (no loop, no token leak) when renewal itself is rejected", async () => {
    const mint = makeFailFetch(401);
    const { transport, sent } = await setup(mint);
    const err = await transport.request("{ result }", {}).catch((e) => e);
    expect(err.message).toMatch(/renewal after HTTP 401 failed/);
    expect(String(err.message)).not.toMatch(/stale_seed|sec/);
    expect(sent.length).toBe(1);
  });

  it("does not retry more than once if the renewed token is also rejected", async () => {
    const mint = makeFetch("still_bad");
    const { transport, sent } = await setup(mint);
    await expect(transport.request("{ result }", {})).rejects.toThrow(/HTTP 401/);
    expect(sent.length).toBe(2);
  });
});
