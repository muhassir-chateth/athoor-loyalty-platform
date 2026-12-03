import { MANUAL_REWARDS_LIVE_SHOP } from "../redemption/manualCancellationWebhook.js";
import { ShopifyGraphqlTransport, type FetchLike } from "../shopify/graphqlClient.js";
import { WEBHOOK_CALLBACK_PATH } from "./registration.js";

const CALLBACK = `https://athoor-loyalty-platform.onrender.com${WEBHOOK_CALLBACK_PATH}`;
type Subscription = { uri: string; format: string; includeFields: string[] | null };
type Transport = Pick<ShopifyGraphqlTransport, "request">;

export async function ensureRewardCancellationSubscription(
  shop: string, token: string, transport?: Transport, requireProductWrite = false,
): Promise<void> {
  if (shop !== MANUAL_REWARDS_LIVE_SHOP) throw new Error("Unexpected production Shopify store");
  const fetchWithTimeout: FetchLike = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(5000) });
  const client = transport ?? new ShopifyGraphqlTransport(shop, token, fetchWithTimeout);
  const { shop: identity, currentAppInstallation, webhookSubscriptions } = await client.request<{
    shop: { myshopifyDomain: string; plan: { partnerDevelopment: boolean } };
    currentAppInstallation: { accessScopes: Array<{ handle: string }> };
    webhookSubscriptions: { nodes: Subscription[]; pageInfo: { hasNextPage: boolean } };
  }>(`query {
    shop { myshopifyDomain plan { partnerDevelopment } }
    currentAppInstallation { accessScopes { handle } }
    webhookSubscriptions(first: 50, topics: [DRAFT_ORDERS_DELETE]) {
      nodes { uri format includeFields } pageInfo { hasNextPage }
    }
  }`, {});
  if (identity.myshopifyDomain !== shop || identity.plan.partnerDevelopment ||
      !currentAppInstallation.accessScopes.some(({ handle }) => handle === "write_draft_orders")) {
    throw new Error("Production draft permission is unavailable");
  }
  if (requireProductWrite && !currentAppInstallation.accessScopes.some(({ handle }) => handle === "write_products")) {
    throw new Error("Production product permission is unavailable");
  }
  const existing = webhookSubscriptions.nodes.filter(node => node.uri === CALLBACK);
  const isExpected = (node: Subscription) =>
    node.uri === CALLBACK && node.format === "JSON" &&
    node.includeFields?.length === 1 && node.includeFields[0] === "id";
  if (existing.length === 1 && isExpected(existing[0]!) && !webhookSubscriptions.pageInfo.hasNextPage) return;
  if (existing.length || webhookSubscriptions.pageInfo.hasNextPage) {
    throw new Error("An existing cancellation subscription requires review");
  }
  const { webhookSubscriptionCreate } = await client.request<{
    webhookSubscriptionCreate: { webhookSubscription: Subscription | null; userErrors: unknown[] };
  }>(`mutation ($callback: String!) {
    webhookSubscriptionCreate(topic: DRAFT_ORDERS_DELETE,
      webhookSubscription: {uri: $callback, format: JSON, includeFields: ["id"]}) {
      webhookSubscription { uri format includeFields } userErrors { message }
    }
  }`, { callback: CALLBACK });
  const { webhookSubscription, userErrors } = webhookSubscriptionCreate;
  if (!webhookSubscription || userErrors.length || !isExpected(webhookSubscription)) {
    throw new Error("Shopify did not confirm the cancellation subscription");
  }
}
