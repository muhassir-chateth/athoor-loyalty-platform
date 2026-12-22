/**
 * Concrete Shopify Admin API clients (tasks 5.4 & 6.7).
 *
 * These are the PRODUCTION implementations of the two injectable boundaries the
 * higher-level components depend on:
 *   - {@link ShopifyGraphqlAdminClient} implements {@link ShopifyAdminClient}
 *     (from `adminGateway.ts`): mints a single-use, customer-bound discount code
 *     via `discountCodeBasicCreate` (Req 3.5 / 3.6, Property 10).
 *   - {@link ShopifyGraphqlMetafieldClient} implements
 *     {@link CustomerMetafieldClient} (from `metafieldCache.ts`): writes the
 *     `loyalty.*` display metafields via `metafieldsSet` (Req 15.5).
 *
 * Both speak the Admin GraphQL API through the shared
 * {@link ShopifyGraphqlTransport}, which enforces the error-mapping contract the
 * gateway/writer rely on:
 *   - HTTP 429 / GraphQL `THROTTLED` → {@link ShopifyThrottleError} (retryable);
 *   - everything else (HTTP errors, GraphQL `errors`, mutation `userErrors`) →
 *     {@link ShopifyAdminRequestError} (hard failure).
 *
 * SECURITY: HTTPS only; the access token travels solely in the
 * `X-Shopify-Access-Token` header and is never logged or embedded in a thrown
 * error. Both clients are side-effect-free at construction and take an optional
 * injected `fetch` so tests never touch the network.
 */
import type {
  DiscountCode,
  DiscountInput,
  ShopifyAdminClient,
} from "./adminGateway.js";
import type {
  CustomerMetafieldClient,
  MetafieldWriteInput,
} from "./metafieldCache.js";
import {
  assertNoUserErrors,
  numericIdFromGid,
  ShopifyGraphqlTransport,
  type FetchLike,
  type ShopifyUserError,
} from "./graphqlClient.js";

/* -------------------------------------------------------------------------- */
/* Discount-code client (Req 3.5 / 3.6, Property 10)                          */
/* -------------------------------------------------------------------------- */

/** The `discountCodeBasicCreate` mutation minting a single-use, customer-bound code. */
const DISCOUNT_CODE_BASIC_CREATE = /* GraphQL */ `
  mutation discountCodeBasicCreate($basicCodeDiscount: DiscountCodeBasicInput!) {
    discountCodeBasicCreate(basicCodeDiscount: $basicCodeDiscount) {
      codeDiscountNode {
        id
        codeDiscount {
          ... on DiscountCodeBasic {
            title
            codes(first: 1) {
              nodes { code }
            }
          }
        }
      }
      userErrors {
        field
        message
        code
      }
    }
  }
`;

interface DiscountCodeBasicCreateData {
  discountCodeBasicCreate: {
    codeDiscountNode: {
      id: string;
      codeDiscount: { title?: string; codes?: { nodes: Array<{ code: string }> } } | null;
    } | null;
    userErrors: ShopifyUserError[];
  };
}

/**
 * Builds the `DiscountCodeBasicInput` for a redemption: a fixed GBP amount off,
 * `usageLimit: 1`, `appliesOncePerCustomer: true`, and `customerSelection`
 * bound to the single customer GID (Req 3.6, Property 10). The amount is sent as
 * a decimal string in the shop currency (GBP).
 */
function buildDiscountInput(input: DiscountInput): Record<string, unknown> {
  return {
    title: `Loyalty reward ${input.code}`,
    code: input.code,
    startsAt: new Date().toISOString(),
    usageLimit: input.usageLimit,
    appliesOncePerCustomer: input.appliesOncePerCustomer,
    customerSelection: {
      customers: { add: [input.customerGid] },
    },
    // Rewards never stack with other ORDER/PRODUCT discounts (e.g. ATHOOR15), but
    // may be used alongside a shipping discount such as the delivery privilege.
    combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: true },
    customerGets: {
      value: {
        discountAmount: {
          amount: input.amountOffGBP.toFixed(2),
          appliesOnEachItem: false,
        },
      },
      items: { all: true },
    },
  };
}

/**
 * Concrete {@link ShopifyAdminClient} backed by the Admin GraphQL API. Wired by
 * the {@link ShopifyAdminGateway}, which supplies the backoff/retry loop; this
 * client just performs one mutation per call and translates the response into a
 * {@link DiscountCode}, throwing the throttle/hard-failure errors the gateway
 * expects.
 */
export class ShopifyGraphqlAdminClient implements ShopifyAdminClient {
  private readonly transport: ShopifyGraphqlTransport;

  constructor(shopDomain: string, accessToken: string | (() => Promise<string>), fetchImpl?: FetchLike) {
    this.transport = new ShopifyGraphqlTransport(shopDomain, accessToken, fetchImpl);
  }

  async createSingleUseDiscount(input: DiscountInput): Promise<DiscountCode> {
    const data = await this.transport.request<DiscountCodeBasicCreateData>(
      DISCOUNT_CODE_BASIC_CREATE,
      { basicCodeDiscount: buildDiscountInput(input) },
    );

    const payload = data.discountCodeBasicCreate;
    assertNoUserErrors("discountCodeBasicCreate", payload.userErrors);

    const node = payload.codeDiscountNode;
    // The new Discounts API has no price rule; expose the discount node id only.
    const shopifyDiscountId = numericIdFromGid(node?.id);
    const returnedCode = node?.codeDiscount?.codes?.nodes[0]?.code ?? input.code;

    return {
      code: returnedCode,
      shopifyPriceRuleId: null,
      shopifyDiscountId,
      amountOffGBP: input.amountOffGBP,
    };
  }
}

/* -------------------------------------------------------------------------- */
/* Metafield client (Req 15.5)                                                */
/* -------------------------------------------------------------------------- */

/** The `metafieldsSet` mutation upserting the `loyalty.*` display metafields. */
const METAFIELDS_SET = /* GraphQL */ `
  mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      metafields {
        id
        namespace
        key
      }
      userErrors {
        field
        message
        code
      }
    }
  }
`;

interface MetafieldsSetData {
  metafieldsSet: {
    metafields: Array<{ id: string; namespace: string; key: string }> | null;
    userErrors: ShopifyUserError[];
  };
}

/**
 * Concrete {@link CustomerMetafieldClient} backed by the Admin GraphQL API.
 * Wired by the {@link MetafieldCacheWriter}, which supplies the non-fatal
 * retry/preserve-last-known-good behaviour; this client just performs one
 * `metafieldsSet` per call. A resolved promise means the write succeeded; any
 * failure throws (throttle → retryable, else hard) so the writer can retry.
 */
const CUSTOMER_EXISTS = /* GraphQL */ `
  query LoyaltyCustomerExists($id: ID!) {
    customer(id: $id) { id }
  }
`;
const CUSTOMER_METAFIELD_DEFINITIONS = /* GraphQL */ `
  query LoyaltyMetafieldDefinitions($namespace: String!) {
    metafieldDefinitions(first: 50, ownerType: CUSTOMER, namespace: $namespace) {
      nodes { key type { name } }
    }
  }
`;
interface MetafieldDefinitionsData {
  metafieldDefinitions: { nodes: Array<{ key: string; type: { name: string } }> };
}
export interface MetafieldClientOptions {
  /**
   * Align numeric types with the store's metafield definitions. A store whose
   * definition says `number_decimal` (production's `loyalty.points_balance` and
   * `loyalty.lifetime_points`, created by the previous loyalty app) rejects a
   * `number_integer` write with a userError, so the cache silently goes stale.
   * When enabled, the client reads the namespace's definitions once and writes
   * `number_integer` values as `number_decimal` where the definition requires it
   * (an integer string is a valid decimal). Nothing else is changed. If the
   * lookup fails, the write proceeds with the original types and the lookup is
   * retried on the next write.
   */
  alignWithDefinitions?: boolean;
}
/**
 * Concrete {@link CustomerMetafieldClient} backed by the Admin GraphQL API.
 * Wired by the {@link MetafieldCacheWriter}, which supplies the non-fatal
 * retry/preserve-last-known-good behaviour; this client just performs one
 * `metafieldsSet` per call. A resolved promise means the write succeeded; any
 * failure throws (throttle → retryable, else hard) so the writer can retry.
 */
export class ShopifyGraphqlMetafieldClient implements CustomerMetafieldClient {
  private readonly transport: ShopifyGraphqlTransport;
  private readonly align: boolean;
  private definitionTypes: Map<string, string> | null = null;
  constructor(shopDomain: string, accessToken: string | (() => Promise<string>), fetchImpl?: FetchLike, options: MetafieldClientOptions = {}) {
    this.transport = new ShopifyGraphqlTransport(shopDomain, accessToken, fetchImpl);
    this.align = options.alignWithDefinitions === true;
  }
  private async typesFor(namespace: string): Promise<Map<string, string> | null> {
    if (this.definitionTypes) return this.definitionTypes;
    try {
      const data = await this.transport.request<MetafieldDefinitionsData>(CUSTOMER_METAFIELD_DEFINITIONS, { namespace });
      this.definitionTypes = new Map(data.metafieldDefinitions.nodes.map((d) => [`${namespace}.${d.key}`, d.type.name]));
      return this.definitionTypes;
    } catch {
      return null;
    }
  }
  async writeCustomerMetafields(input: MetafieldWriteInput): Promise<void> {
    const namespaces = [...new Set(input.metafields.map((f) => f.namespace))];
    const defs = this.align && namespaces.length === 1 ? await this.typesFor(namespaces[0]!) : null;
    const metafields = input.metafields.map((f) => ({
      ownerId: input.customerGid,
      namespace: f.namespace,
      key: f.key,
      type: f.type === "number_integer" && defs?.get(`${f.namespace}.${f.key}`) === "number_decimal" ? "number_decimal" : f.type,
      value: f.value,
    }));
    const data = await this.transport.request<MetafieldsSetData>(METAFIELDS_SET, { metafields });
    assertNoUserErrors("metafieldsSet", data.metafieldsSet.userErrors);
  }

  /**
   * Read-only: does Shopify still hold this customer? Used by the writer only
   * after a permanent rejection, to tell "customer deleted in Shopify" (an
   * expected state; the loyalty ledger outlives it) from a real cache failure.
   * Returns null when the lookup itself fails, so an outage is never mistaken
   * for a deletion.
   */
  async customerExists(customerGid: string): Promise<boolean | null> {
    try {
      const data = await this.transport.request<{ customer?: { id?: string } | null }>(CUSTOMER_EXISTS, { id: customerGid });
      // Only an explicit `customer: null` (no errors) means "Shopify has no such
      // customer". Any other shape is unknown, never a deletion.
      if (data.customer === null) return false;
      if (data.customer && typeof data.customer.id === "string") return true;
      return null;
    } catch {
      return null;
    }
  }
}
