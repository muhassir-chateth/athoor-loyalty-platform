import { describe, expect, it, vi } from "vitest";
import { MANUAL_REWARDS_DEV_SHOP, MANUAL_REWARDS_LIVE_SHOP } from "../redemption/manualCancellationWebhook.js";
import type { ShopifyGraphqlTransport } from "../shopify/graphqlClient.js";
import { ensureRewardCancellationSubscription } from "./rewardCancellationRegistration.js";

const subscription = {
  uri: "https://athoor-loyalty-platform.onrender.com/webhooks/shopify",
  format: "JSON",
  includeFields: ["id"],
};

function shopState(nodes: unknown[] = [], handles = ["write_draft_orders"]) {
  return {
    shop: { myshopifyDomain: MANUAL_REWARDS_LIVE_SHOP, plan: { partnerDevelopment: false } },
    currentAppInstallation: { accessScopes: handles.map(handle => ({ handle })) },
    webhookSubscriptions: { nodes, pageInfo: { hasNextPage: false } },
  };
}

function transport() {
  const request = vi.fn();
  return { request, client: { request } as Pick<ShopifyGraphqlTransport, "request"> };
}

describe("live draft cancellation subscription", () => {
  it("verifies the target shop and permission before registering an ID-only webhook", async () => {
    const { request, client } = transport();
    request.mockResolvedValueOnce(shopState()).mockResolvedValueOnce({
      webhookSubscriptionCreate: { userErrors: [], webhookSubscription: subscription },
    });
    await ensureRewardCancellationSubscription(MANUAL_REWARDS_LIVE_SHOP, "unused", client);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1]?.[0]).toContain('includeFields: ["id"]');
    expect(request.mock.calls[1]?.[1]).toEqual({ callback: subscription.uri });
  });

  it("reuses the existing matching subscription without an additional write", async () => {
    const { request, client } = transport();
    request.mockResolvedValue(shopState([subscription]));
    await ensureRewardCancellationSubscription(MANUAL_REWARDS_LIVE_SHOP, "unused", client);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("refuses to replace an existing subscription with broader fields", async () => {
    const { request, client } = transport();
    request.mockResolvedValue(shopState([{ ...subscription, includeFields: null }]));
    await expect(ensureRewardCancellationSubscription(MANUAL_REWARDS_LIVE_SHOP, "unused", client))
      .rejects.toThrow("requires review");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("refuses to register without the needed live permission", async () => {
    const { request, client } = transport();
    request.mockResolvedValue(shopState([], ["read_draft_orders"]));
    await expect(ensureRewardCancellationSubscription(MANUAL_REWARDS_LIVE_SHOP, "unused", client))
      .rejects.toThrow("permission is unavailable");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("leaves the development store untouched", async () => {
    const { request, client } = transport();
    await expect(ensureRewardCancellationSubscription(MANUAL_REWARDS_DEV_SHOP, "unused", client))
      .rejects.toThrow("Unexpected production Shopify store");
    expect(request).not.toHaveBeenCalled();
  });
});
