import type { WebhookJob } from "../webhooks/enqueue.js";
import type { LedgerRepository, Queryable } from "../ledger/repository.js";
import type { Transactor } from "./redeem.js";
import { settleManualReward } from "./manualReservations.js";
import { ShopifyGraphqlTransport } from "../shopify/graphqlClient.js";

export const DRAFT_ORDERS_DELETE = "draft_orders/delete";
export const MANUAL_REWARDS_LIVE_SHOP = "myathoorlondon.myshopify.com";
export const MANUAL_REWARDS_DEV_SHOP = "athoor-loyalty-staging.myshopify.com";

type CheckoutOutcome = "paid" | "revoked_unpaid" | "unknown";
type CancellationVerifier = (
  draftId: string, tag: string, customer: string, reservedAt: Date,
) => Promise<CheckoutOutcome>;

interface CancellationDeps {
  repo: LedgerRepository;
  transactor: Transactor;
  query: Queryable;
  verifyCancellation: CancellationVerifier;
  shopDomain?: string;
}

function draftIdFromDelete(payload: unknown): string | undefined {
  if (typeof payload !== "object" || payload === null || !("id" in payload)) return;
  const id = payload.id;
  if (typeof id === "number" && (!Number.isSafeInteger(id) || id <= 0)) return;
  if (typeof id !== "string" && typeof id !== "number") return;
  if (/^[1-9]\d*$/.test(String(id))) return `gid://shopify/DraftOrder/${id}`;
}

export async function handleManualDraftDeleted(
  job: WebhookJob, deps: CancellationDeps,
): Promise<string | undefined> {
  if (job.topic !== DRAFT_ORDERS_DELETE || job.shopDomain !== (deps.shopDomain ?? MANUAL_REWARDS_DEV_SHOP)) return;
  const draftId = draftIdFromDelete(job.payload);
  if (!draftId) return;
  const reservation = (await deps.query.query<{
    customer_id: string;
    cancellation_tag: string;
    shopify_customer_id: string | number;
    created_at: Date;
  }>(
    `SELECT r.customer_id, r.cancellation_tag, c.shopify_customer_id, r.created_at
     FROM manual_reward_reservations r JOIN customers c ON c.id = r.customer_id
     WHERE r.draft_id = $1 AND r.status = 'reserved' AND r.cancellation_tag IS NOT NULL`, [draftId],
  )).rows[0];
  if (!reservation) return;

  let verifiedCancellation = false;
  const status = await settleManualReward(reservation.customer_id, draftId, {
    db: deps.transactor,
    repo: deps.repo,
    checkout: {
      readDraft: () => Promise.reject(new Error("A deletion event cannot reserve points.")),
      readOutcome: async () => {
        const outcome = await deps.verifyCancellation(
          draftId, reservation.cancellation_tag, String(reservation.shopify_customer_id), reservation.created_at,
        );
        verifiedCancellation = outcome === "revoked_unpaid";
        return outcome;
      },
    },
  });
  if (status === "reserved") throw new Error("Draft cancellation could not be confirmed.");
  if (verifiedCancellation && status === "cancelled") return reservation.customer_id;
}

const CHECK_DELETED_DRAFT = /* GraphQL */ `
  query ManualRewardDraftCancellation($id: ID!, $query: String!, $recent: String!) {
    draftOrder(id: $id) { id }
    linked: orders(first: 5, query: $query) { nodes { tags displayFinancialStatus } pageInfo { hasNextPage } }
    recent: orders(first: 1, query: $recent) { nodes { id } }
  }
`;

/** Shopify copies draft order tags to the resulting order. A linked order keeps the hold. */
export function shopifyManualCancellationVerifier(token: string, shopDomain = MANUAL_REWARDS_DEV_SHOP): CancellationVerifier {
  const client = new ShopifyGraphqlTransport(shopDomain, token);
  return async (id, tag, customer, reservedAt) => {
    if (!/^[1-9]\d*$/.test(customer) || Date.now() - reservedAt.getTime() >= 59 * 86_400_000) return "unknown";
    const result = await client.request<{
      draftOrder: { id: string } | null;
      linked: { nodes: { tags: string[]; displayFinancialStatus: string | null }[]; pageInfo: { hasNextPage: boolean } };
      recent: { nodes: { id: string }[] };
    }>(CHECK_DELETED_DRAFT, {
      id, query: `tag:${tag}`,
      recent: `customer_id:${customer} created_at:>='${reservedAt.toISOString()}'`,
    });
    if (result.linked.nodes.some(order => order.tags.includes(tag) && order.displayFinancialStatus === "PAID")) return "paid";
    if (result.draftOrder !== null || result.linked.nodes.length || result.linked.pageInfo.hasNextPage || result.recent.nodes.length) return "unknown";
    return "revoked_unpaid";
  };
}
