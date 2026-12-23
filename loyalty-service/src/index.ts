// TLS CA patch — must be the first import so pg/pg-boss inherit it.
import "./tls-bootstrap.js";
import { createGuardedMarkdown } from "./redemption/guardedMarkdown.js";
import { createRewardCheckoutService } from "./redemption/rewardCheckout.js";
import { createTokenManager } from "./shopify/tokenManager.js";
import { shopifyRewardCheckoutGateway } from "./shopify/rewardCheckoutGateway.js";
import { ensureRewardCancellationSubscription } from "./webhooks/rewardCancellationRegistration.js";
import { handleManualDraftDeleted, MANUAL_REWARDS_LIVE_SHOP, shopifyManualCancellationVerifier } from "./redemption/manualCancellationWebhook.js";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { stagingAuditPool } from "./privacy/stagingAccessAudit.js";
import { createPool } from "./db.js";
import { createQueue } from "./queue.js";
import { CountingMetafieldFailureRecorder } from "./shopify/metafieldFailureMonitor.js";
import {
  DELIVERY_PRIVILEGE_JOB,
  PgBossDeliveryPrivilegeEnqueuer,
  registerDeliveryPrivilegeWorker,
} from "./privilege/deliveryPrivilege.js";
import { PgWebhookEventStore } from "./webhooks/eventStore.js";
import { PgBossWebhookEnqueuer, WEBHOOK_PROCESS_QUEUE } from "./webhooks/enqueue.js";
import { LedgerRepository } from "./ledger/repository.js";
import { PgAuditTrailRecorder } from "./admin/auditTrail.js";
import { SharedSecretAdminAuthenticator } from "./admin/adminAuth.js";
import { CompositeAdminAuthenticator, HttpJwksSource, PgStaffDirectory, SupabaseStaffAuthenticator } from "./admin/staffAuth.js";
import { PgConsoleReadSource } from "./admin/consoleReads.js";
import { Customer360, PgCustomer360Source } from "./admin/customer360.js";
import { ExecutiveAnalytics, PgExecutiveSource } from "./admin/executive.js";
import { CustomerErasure, OperationGuard, PgStaffAdmin, pgTransactor } from "./admin/staffOps.js";
import { ShopifyCustomerReader } from "./admin/consoleShopify.js";
import { LedgerAdminAdjustmentService } from "./admin/adjustmentService.js";
import { PgAdminCustomerLedgerSource } from "./admin/customerView.js";
import { PgFraudReviewSource } from "./admin/fraudReview.js";
import {
  CallbackAdminOperationsService,
  MigrationNotEnabledError,
  ReconciliationUnavailableError,
  summarizeReconciliation,
} from "./admin/operations.js";
import {
  DefaultMembershipCredentialService,
  PgMembershipTierSource,
} from "./membership/credential.js";
import type { Queryable } from "./ledger/repository.js";
import { registerWebhookProcessingWorker, type Transactor } from "./worker.js";
import { DueWorkScheduler, startDueWorkTicker } from "./scheduling/dueWorkScheduler.js";
import { PgDueWorkStatusSource } from "./scheduling/dueWork.js";
import { PgLatestBackupSource } from "./reliability/backupRuns.js";
import { EXPIRY_SCAN_JOB, registerExpiryScan } from "./expiry/scheduler.js";
import { registerRetentionPurgeJob } from "./privacy/retentionPurge.js";
import {
  PgBossPreExpiryNotifier,
  PRE_EXPIRY_NOTIFY_JOB,
} from "./expiry/preExpiryNotify.js";
import { registerPreExpiryEmailWorker, LoggingEmailProvider } from "./expiry/emailProvider.js";
import { ShopifyGraphqlAdminClient, ShopifyGraphqlMetafieldClient } from "./shopify/adminClient.js";
import { ShopifyAdminGateway } from "./shopify/adminGateway.js";
import {
  MetafieldCacheWriter,
  PgBossMetafieldCacheEnqueuer,
  registerMetafieldCacheWorker,
  METAFIELD_CACHE_JOB,
} from "./shopify/metafieldCache.js";
import {
  registerDiscountCodeWorker,
  PgBossDiscountCodeEnqueuer,
  DISCOUNT_CODE_JOB,
} from "./redemption/generateDiscountCode.js";
import { PgCustomerResolver } from "./auth/identity.js";
import { PgIdempotencyStore } from "./idempotency/store.js";
import { assignReferralCode, awardReferralFirstPurchase } from "./referral/referral.js";
import { PgCustomerBalanceSource } from "./routes/balance.js";
import { DbEntitlementResolver } from "./benefits/entitlementResolver.js";
import { PgLedgerHistorySource } from "./routes/history.js";
import { CachingPortalOrderSource, ShopifyPortalOrderSource } from "./routes/orders.js";
import {
  CachingPortalCatalogSource,
  ShopifyPortalCatalogSource,
} from "./routes/catalog.js";
import { PgWishlistWriteStore } from "./routes/wishlist.js";
import { PgPortalRedemptionSource } from "./routes/redemptions.js";
import { ShopifyGraphqlTransport } from "./shopify/graphqlClient.js";
import { INVENTORY_API_VERSION, ShopifyInventoryGateway } from "./inventory/gateway.js";
import { PgInventoryStore } from "./inventory/pgStore.js";
import { runRebalance, type RebalanceDeps } from "./inventory/rebalancer.js";
import { INVENTORY_REBALANCE_JOB, INVENTORY_SWEEP_JOB, INVENTORY_SWEEP_SECONDS, InventoryPoolService } from "./inventory/service.js";
import { isV4Active } from "./privilege/ruleVersion.js";
import { confirmV4DeliveryManually, runV4Maturity } from "./privilege/v4Earning.js";
import { shopifyDeliveryEvidence, V4_MATURITY_CRON, V4_MATURITY_JOB } from "./privilege/v4Delivery.js";
import { shopifyV4Gateway, singleBottleRules } from "./privilege/v4Redemption.js";
import { releaseExpiredRewardCheckouts, rewardCheckoutHoldHours } from "./redemption/rewardCheckout.js";
const REWARD_CHECKOUT_EXPIRY_JOB = "rewardCheckoutExpiry";
import { BIRTHDAY_JOB, birthdayRewardEnabled, runBirthdayRewards, shopifyBirthdayGateway } from "./privilege/v4Birthday.js";
import { markBirthdayRedeemed, shopifyBirthdayRedemptionGateway, type PaidOrderEvidence } from "./privilege/v4BirthdayRedemption.js";
import { BIRTHDAY_DELIVERY_JOB, birthdayDeliveryEnabled, birthdayDeliveryMaxShippingGbp, releaseBirthdayDelivery, shopifyBirthdayDeliveryGateway } from "./privilege/v4BirthdayDelivery.js";
import { verifyBirthdayOffer } from "./privilege/v4BirthdayVerify.js";
import { PgFragranceProfileDataSource } from "./profile/fragranceProfile.js";
import { PgPortalVisitRecorder, PgProfilePreferenceStore } from "./routes/profile.js";
import { buildExportReaders } from "./privacy/exportComposition.js";
import {
  readCustomerAddresses,
  readCustomerConsent,
  readCustomerIdentity,
} from "./portal/repository/customerIdentity.js";
import { RecentlyViewedStore } from "./profile/recentlyViewed.js";
import { RulesBasedSuggestionEngine } from "./profile/suggestions.js";
import { DbMarketConfigProvider } from "./markets/marketConfig.js";
import {
  CachingPurchaseHistorySource,
  PgShopifyCustomerIdLookup,
  ShopifyGraphqlPurchaseHistorySource,
} from "./shopify/purchaseHistory.js";
import { ProviderMarketConfigDriftSource } from "./markets/configDrift.js";
import { DbChannelReachabilitySource } from "./channel/reachability.js";
import {
  BenefitRequestService,
  PgBenefitRequestStore,
} from "./admin/benefitRequests.js";
import { PgDeviceTokenStore } from "./devices/deviceTokens.js";
import { registerReconciliationJob, runReconciliation } from "./reconciliation/reconcile.js";
import { shopifyDiscountReader } from "./admin/finance.js";
import { createStaleAnalyticsRefresher } from "./admin/lazyAnalyticsRefresh.js";
import { ANALYTICS_REFRESH_JOB } from "./admin/analyticsService.js";
import { PgAnalyticsDataSource } from "./admin/pgAnalyticsDataSource.js";
import { CachedAggregateAnalyticsService } from "./admin/analyticsService.js";
import { LazyEnrollmentGate } from "./enrollment/ensureCustomerEnrollment.js";
import { shouldWireLazyEnrollment } from "./bootWiring.js";

/**
 * Service entrypoint. Loads validated config, wires the durable webhook dedupe
 * store (Postgres) and hand-off queue (pg-boss), registers the background
 * workers + recurring schedulers (this is the final wiring wave), builds the
 * app, and listens. Wires graceful shutdown so in-flight requests can drain.
 *
 * This file is BOOT GLUE. It constructs the already-implemented production
 * components (Shopify Admin clients/gateway, metafield cache writer, workers,
 * schedulers, analytics reader) and connects them to pg-boss/Postgres; it
 * introduces no domain logic. Because it needs a live Postgres/pg-boss/Shopify
 * to run, this wiring is NOT exercised by the unit-test suite — its correctness
 * is a type-level + static-review concern (the individual components it wires
 * are each unit-tested in isolation with fakes).
 *
 * FAIL-SAFE BOOT: the Admin-dependent workers (discount-code, metafield-cache)
 * and the reconciliation scheduler require a real Shopify Admin API token
 * (the transport is constructed with it). When the token is ABSENT — local /
 * non-Shopify runs — they are SKIPPED with a clear warning rather than stubbed
 * with a fake client, so the service still boots and serves the ledger.
 *
 * SAFETY: connecting to Postgres/pg-boss touches only OUR datastore. No Shopify
 * Admin API call is made at startup — the Admin clients only issue requests when
 * a queued job runs. Webhook topic registration is a separate deploy step (see
 * src/webhooks/registration.ts) and is never run here.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const auditUrl = process.env.STAGING_ACCESS_AUDIT_DATABASE_URL;
  const auditKey = process.env.STAGING_ACCESS_AUDIT_KEY;
  if ((auditUrl !== undefined || auditKey !== undefined) &&
      (!auditUrl || !auditKey || !/^[0-9a-f]{64}$/i.test(auditKey))) {
    throw new Error("The staging access audit requires a writer URL and a 32-byte hex key.");
  }
  const auditPool = auditUrl ? stagingAuditPool(config, auditUrl) : undefined;

  // Shopify Admin token manager — auto-renews the 24h client-credentials token
  // before expiry.  The static SHOPIFY_ADMIN_API_TOKEN is accepted as the seed;
  // when SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET are also bound the manager
  // renews silently without any redeploy.  All Shopify Admin clients receive
  // `() => tokenMgr.getToken()` so every request uses the current token.
  const tokenMgr = createTokenManager(process.env);
  // Admin access is available with EITHER a static seed token OR client
  // credentials alone. Client-credentials-only mode means the service only ever
  // uses tokens minted for ITS OWN app (no borrowed token from another app).
  const hasClientCredentials = Boolean(process.env.SHOPIFY_CLIENT_ID && process.env.SHOPIFY_CLIENT_SECRET);
  const adminAvailable = Boolean(config.shopify.adminApiToken) || hasClientCredentials;
  if (adminAvailable) {
    // Prime runs in the background; with a seed token the seed is usable immediately.
    tokenMgr.prime().catch(e =>
      process.stderr.write(`[tokenManager] Prime failed: ${e.message}\n`),
    );
  }
  const adminToken = adminAvailable
    ? Object.assign(() => tokenMgr.getToken(), {
        refreshAfterRejection: (rejected: string) => tokenMgr.refreshAfterRejection(rejected),
      })
    : undefined;

  const pool = createPool(config);
  const boss = createQueue(config);
  await boss.start();
  // Ensure the hand-off queue exists before the receiver enqueues to it.
  await boss.createQueue(WEBHOOK_PROCESS_QUEUE);
  // The discount-code queue must exist before `POST /v1/redeem` enqueues a job
  // for a committed redemption (Req 3.5), independent of whether the Admin-gated
  // discount-code worker below is registered. Creating it here (idempotent) lets
  // the redeem route hand off even on a non-Shopify/local boot; the worker that
  // consumes it starts only when an Admin token is configured.
  await boss.createQueue(DISCOUNT_CODE_JOB);

  // Admin management surface (task 17.1). A pool-backed transactor runs the
  // adjustment/credit ledger append + audit append atomically (Req 10.9); the
  // shared-secret authenticator denies access without the configured admin
  // credential (Req 10.1), failing closed when no secret is configured.
  const ledgerRepo = new LedgerRepository(pool);
  const auditRecorder = new PgAuditTrailRecorder(pool);
  const adminTransactor = async <T>(work: (tx: Queryable) => Promise<T>): Promise<T> => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  };

  // Background processing wiring (boot glue only — see src/worker.ts,
  // src/scheduler.ts). A single pool-backed transactor object satisfies the
  // structurally-identical `Transactor` each earning/clawback/expiry/redemption
  // unit declares, reusing the same atomic BEGIN/COMMIT/ROLLBACK helper as the
  // admin surface. No new domain logic is introduced here.
  const transactor: Transactor = { transaction: adminTransactor };

  // One store instance serves both lifecycle points: the receiver records
  // RECEIPT (the dedupe gate) and the worker records the OUTCOME (task 23).
  const webhookEventStore = new PgWebhookEventStore(pool);

  // Admin-gated collaborators, assigned by the token gate further down. They are
  // read LAZILY (via getters) by the app dependencies below, so the wiring order
  // stays: build app → gate on the Admin token → assign. On a non-Shopify boot
  // they stay undefined and every consumer degrades to the documented fail-safe
  // behaviour (no cache refresh; reconciliation without the metafield writer).
  let metafieldEnqueuer: PgBossMetafieldCacheEnqueuer | undefined;
  let reconciliationMetafieldWriter: MetafieldCacheWriter | undefined;

  // Purchase history for the Fragrance_Profile (task 44, Req 17.1/17.6). Built
  // BEFORE `buildApp` because the profile data source is constructed eagerly,
  // unlike the queue-backed collaborators above. Read-only: it issues Admin
  // GraphQL queries and nothing else. `app.log` is not available yet, so the
  // degradation reporter is bound lazily below via the mutable `app` reference.
  let purchaseHistoryDegraded: ((err: unknown, customerId: string) => void) | undefined;
  // One Shopify reader for the staff console (Customer 360 + executive analytics share its 60 s cache).
  const consoleShopifyReader = config.staffConsole.enabled && adminToken ? new ShopifyCustomerReader(new ShopifyGraphqlTransport(config.shopify.shopDomain, adminToken)) : null;
  const shopifyPurchaseHistory = adminToken
    ? new CachingPurchaseHistorySource(
        new ShopifyGraphqlPurchaseHistorySource(
          config.shopify.shopDomain,
          adminToken,
          new PgShopifyCustomerIdLookup(pool),
        ),
        {
          onDegraded: (err, customerId) => purchaseHistoryDegraded?.(err, customerId),
        },
      )
    : undefined;
  // Portal orders (task 8.1/8.2, Req 6.1–6.5/6.12). Shopify is authoritative and
  // nothing is copied into Postgres (Req 3.3, §7.1), so this is the ONLY thing
  // that makes `GET /v1/orders` and `GET /v1/orders/:orderId` return real data.
  //
  // Read-only: the source issues two Admin GraphQL QUERIES, both rooted at
  // `customer(id:)` with the GID derived from the verified scope, and the document
  // guard in `portal/repository/shopifyScope.ts` refuses any document containing a
  // mutation — so this wiring cannot grow a write.
  //
  // Wrapped in the §7.6 caching shape (60 s TTL, 2.5 s hard timeout, in-flight
  // coalescing, failures never cached) — the SAME mechanism the purchase-history
  // source above uses, shared via `shopify/coalescingCache.ts` rather than copied.
  // Unlike purchase history it does NOT degrade to empty: an empty orders list
  // would read as "you have never bought anything", so a failure surfaces as
  // `502 upstream_unavailable` and the client shows its Orders degraded state.
  //
  // Without an Admin token the source is left unwired and the endpoints answer
  // `502 upstream_unavailable` via `UnconfiguredPortalOrderSource`. NOT an empty
  // page: this service cannot reach the store, and saying "you have no orders"
  // instead would be the one falsehood §6.3 N1's dedicated 502 exists to avoid.
  const portalOrderSource = adminToken
    ? new CachingPortalOrderSource(
        new ShopifyPortalOrderSource({
          transport: new ShopifyGraphqlTransport(
            config.shopify.shopDomain,
            adminToken,
          ),
          lookup: new PgShopifyCustomerIdLookup(pool),
        }),
      )
    : undefined;

  // N6-N9's Shopify source (tasks 14.1-14.4). Same Admin credential, and a THIRD
  // security class again: these are the only portal paths that WRITE to Shopify, so
  // every document goes through the six-name customer-mutation allowlist rather
  // than either read guard. `write_customers` is granted on production, confirmed
  // by introspecting the live access scopes rather than taken from the closure
  // record alone (D8 / OQ-11).
  //
  // Without an Admin token the source is left unwired and every N6-N9 route answers
  // `502`. Never an empty identity or a default consent state: reporting "not
  // subscribed" for a customer Shopify has as subscribed would be inventing a
  // compliance-relevant fact.
  const portalCustomerWriteSource = adminToken
    ? {
        transport: new ShopifyGraphqlTransport(
          config.shopify.shopDomain,
          adminToken,
        ),
        lookup: new PgShopifyCustomerIdLookup(pool),
      }
    : undefined;
  // N4's catalogue source (task 8.4). Same Admin credential, DIFFERENT security
  // class: products are global, so this path is validated by
  // `assertGlobalCatalogueQuery` — which proves the query cannot reach
  // customer-owned data — rather than by the customer-scoped guard. Undefined
  // without a token, in which case the route answers `502` rather than reporting
  // every requested product as deleted.
  const portalCatalogSource = adminToken
    ? new CachingPortalCatalogSource(
        new ShopifyPortalCatalogSource({
          transport: new ShopifyGraphqlTransport(
            config.shopify.shopDomain,
            adminToken,
          ),
        }),
      )
    : undefined;

  // Build the app up-front so its logger is available for boot-time wiring
  // warnings. Analytics is served from the hourly-refreshed materialized views
  // via the Pg-backed data source (Req 20; the refresh job is registered below).
  // Lazy-enrollment gate (config default: OFF). Built after `app` so the
  // degradation reporter can use `app.log`. The gate holds a reference to the
  // reporter, not to the app reference itself, so construction order is safe.
  // When the flag is false the gate is undefined and the auth layer falls
  // through to the normal 401, exactly as today.
  let lazyEnroller: LazyEnrollmentGate | undefined;

  const liveDraftCancellation = config.shopify.shopDomain === MANUAL_REWARDS_LIVE_SHOP
    && config.rewardDraftCancellationEnabled;
  const liveAdminToken = adminToken;
  let cancellationReady = false;
  let markdownReady = false;
  if (liveDraftCancellation && liveAdminToken && config.shopify.webhookSecret) {
    try {
      // Resolve a one-time string token for the synchronous subscription check.
      // These are production-only paths; on staging liveDraftCancellation is false.
      const resolvedToken = await liveAdminToken();
      await pool.query("SELECT draft_id FROM manual_reward_reservations LIMIT 0");
      await pool.query("SELECT draft_id FROM manual_reward_reservation_lots LIMIT 0");
      await ensureRewardCancellationSubscription(config.shopify.shopDomain, resolvedToken);
      cancellationReady = true;
      await ensureRewardCancellationSubscription(config.shopify.shopDomain, resolvedToken, undefined, true);
      markdownReady = Boolean(config.admin.authSecret);
    } catch {
      // Keep customer redemption disabled when the live setup cannot be verified.
    }
  }
  const checkoutGateway = markdownReady && liveAdminToken && process.env.LIVE_GUARDED_REWARD_CHECKOUT === "true"
    ? shopifyRewardCheckoutGateway(config.shopify.shopDomain, await liveAdminToken(), config.shopify.storefrontDomain)
    : undefined;

  // Shared by the metafield writer below and /health (failed cache writes are visible).
  const metafieldFailures = new CountingMetafieldFailureRecorder();
  // Shared bottle pool (default OFF). Needs the service's own Admin access with
  // read/write_inventory and INVENTORY_LOCATION_ID. Writes stay paused until the
  // owner sets the physical count and un-pauses in the console.
  let inventoryService: InventoryPoolService | undefined;
  let inventoryDeps: RebalanceDeps | undefined;
  let inventoryLog: (e: Record<string, unknown>) => void = (e) => process.stdout.write(JSON.stringify(e) + "\n");
  if (process.env.INVENTORY_POOLS_ENABLED === "true") {
    const locationId = (process.env.INVENTORY_LOCATION_ID ?? "").trim();
    if (!adminToken || !locationId) {
      process.stderr.write("[inventory] INVENTORY_POOLS_ENABLED=true but the Admin token or INVENTORY_LOCATION_ID is missing; pool disabled\n");
    } else {
      const transport = new ShopifyGraphqlTransport(config.shopify.shopDomain, adminToken, undefined, INVENTORY_API_VERSION);
      const store = new PgInventoryStore(pool);
      inventoryDeps = { store, gateway: new ShopifyInventoryGateway((q, v) => transport.request(q, v), locationId), log: (e) => inventoryLog(e) };
      await boss.createQueue(INVENTORY_REBALANCE_JOB);
      inventoryService = new InventoryPoolService({
        ...inventoryDeps,
        // requested_at lets a run already in progress pick up the change even if the queue coalesces this job.
        enqueueRebalance: async (trigger) => { await store.requestRun(); await boss.send(INVENTORY_REBALANCE_JOB, { trigger }, { singletonKey: "inventory-rebalance", retryLimit: 3, retryDelay: 30 }); },
      });
      const deps = inventoryDeps;
      await boss.work<{ trigger?: string }>(INVENTORY_REBALANCE_JOB, async (jobs) => {
        for (const j of jobs) await runRebalance(deps, String(j.data?.trigger ?? "queue").slice(0, 60));
      });
    }
  }
  const app = buildApp(config, {
    inventory: inventoryService,
    metafieldCacheHealth: metafieldFailures,
    stagingAccessAudit: auditPool && auditKey ? {
      key: Buffer.from(auditKey, "hex"),
      record: async (event) => {
        await auditPool.query(
          "INSERT INTO staging_privacy.access_events (actor, authentication, method, route) VALUES ($1, $2, $3, $4)",
          [event.actor, event.authentication, event.method, event.route],
        );
      },
    } : undefined,
    rewardCheckout: checkoutGateway ? createRewardCheckoutService(transactor, ledgerRepo, checkoutGateway, rewardCheckoutHoldHours()) : undefined,
    keepLegacyRewardCodes: process.env.REWARD_CODES_DURING_CHECKOUT_TRANSITION === "true",
    guardedMarkdown: checkoutGateway ? createGuardedMarkdown(transactor, checkoutGateway) : undefined,
    rewardCheckoutReadiness: liveDraftCancellation ? { cancellationReady, markdownReady } : undefined,
    webhookEventStore,
    webhookEnqueuer: new PgBossWebhookEnqueuer(boss),
    // Pg-backed 24-hour idempotency store (Req 9.6/9.7, task 14). On zero-cost
    // hosting the process spins down after ~15 minutes idle, so the previous
    // in-memory fallback delivered a window of minutes, not a day. Wiring the
    // Pg store here makes the contract real: any client retry with the same
    // Idempotency-Key within 24 h will receive the stored response regardless of
    // spin-downs or restarts. The table is created by migration
    // 1785500000000_create-idempotency-keys.
    idempotencyStore: new PgIdempotencyStore(pool),
    // Pg-backed customer sources for the authenticated `/v1` consumer surface
    // (Req 9.2, 6.x, 17.x, 19.x). Without these the endpoints fail closed
    // (empty/not-found). `tokenVerifier` is intentionally left unwired — no Pg
    // implementation exists and the App Proxy dashboard path does not need it,
    // so Customer Account bearer tokens keep the fail-closed default.
    customerResolver: new PgCustomerResolver(pool),
    // Lazy enrollment fallback (default OFF). Uses a getter so the instance is
    // constructed AFTER `buildApp` returns a logger, matching the pattern
    // established by `metafieldEnqueuer` and `reconciliationMetafieldWriter`.
    get lazyEnroller() {
      return lazyEnroller;
    },
    balanceSource: new PgCustomerBalanceSource(pool),
    historySource: new PgLedgerHistorySource(pool),
    // Orders read live from Shopify (task 8.1/8.2). Undefined without an Admin
    // token, in which case the routes answer `502 upstream_unavailable` via
    // `UnconfiguredPortalOrderSource` — NOT an empty page. See the note above
    // where `portalOrderSource` is built for why that distinction matters.
    ...(portalOrderSource ? { portalOrderSource } : {}),
    // Global catalogue read (task 8.4). Shares the Admin token with the orders
    // source but NOT its scoping: products are global data, validated by
    // `assertGlobalCatalogueQuery` instead. Undefined without a token, in which
    // case the route answers `502` rather than reporting every product deleted.
    ...(portalCatalogSource ? { portalCatalogSource } : {}),
    // N5's wishlist write authority (task 9.1). Registered unconditionally because
    // it is the ONLY path that can remove a wishlist item and the only writer of the
    // explicit-removal tombstone — without it, §8.4 rule 5 stays conditionally false
    // and a removal is undone by the next reconcile.
    wishlistStore: new PgWishlistWriteStore(pool),
    // N16 (task 10.2). Read-only over `redemptions` LEFT JOIN `discount_codes`.
    redemptionSource: new PgPortalRedemptionSource(pool),
    // N10/N11 (task 12.2). Eligibility is evaluated ON READ and the once-per-year
    // guarantee is `birthday_grants UNIQUE (customer_id, grant_year)` — no scheduled
    // job is added and no second reward mechanism exists.
    birthdayDeps: { db: pool },
    // N12/N13 (task 13.2). The SAME pool-backed transactor the earning, clawback,
    // expiry and redemption units use — set-replacements per dimension need real
    // BEGIN/COMMIT atomicity, and reusing the one that already exists is what
    // stops a second, subtly different transaction helper appearing.
    preferencesDeps: { db: pool, transactor },
    // N14/N15 (tasks 15.1, 15.2). The export COMPOSES the shipped readers rather
    // than adding SQL of its own, so there is no second answer to "what does this
    // customer have". `db` also backs the erasure-request INSERT, which stays
    // recordable even when the Shopify credential is absent — a customer's right to
    // ASK does not depend on whether their identity panel is reachable.
    privacyDeps: {
      db: pool,
      exportReaders: buildExportReaders({
        db: pool,
        ...(portalCustomerWriteSource
          ? {
              shopify: {
                identity: (scope) => readCustomerIdentity(portalCustomerWriteSource, scope),
                addresses: (scope) => readCustomerAddresses(portalCustomerWriteSource, scope),
                consent: (scope) => readCustomerConsent(portalCustomerWriteSource, scope),
              },
            }
          : {}),
        balance: new PgCustomerBalanceSource(pool),
        ledger: new PgLedgerHistorySource(pool),
        redemptions: new PgPortalRedemptionSource(pool),
      }),
    },

    // N6/N7/N9 and N8 (task 14). Shopify owns identity, addresses and consent, so
    // these carry no db and no transactor — there is nothing local to write.
    identityDeps: portalCustomerWriteSource ? { deps: portalCustomerWriteSource } : {},
    addressDeps: portalCustomerWriteSource ? { deps: portalCustomerWriteSource } : {},
    // VIP benefits / entitlements (task 30, Req 18.2/18.3/18.5/18.6). The
    // resolver existed since task 15.2 but was NEVER CONSTRUCTED, so Req 18 was
    // unmet end to end (reachability-audit finding 2). Constructing it here gives
    // it its production call site: `GET /v1/benefits`,
    // `POST /v1/benefits/:key/request`, and the `benefits` field on
    // `GET /v1/balance`. It reads the `benefits` table plus the customer's
    // derived tier — the same derivation the balance summary uses — and writes
    // only `benefit_requests`, never the ledger.
    entitlementResolver: new DbEntitlementResolver(pool),
    // DEFAULT options: the existing empty Shopify purchase source stands in
    // until a real Shopify order source is wired; preference data is read from
    // Postgres (Req 17.x).
    // The suggestion engine was the third unreferenced piece of finding 3
    // (task 31): without it `PgFragranceProfileDataSource` returned no
    // suggestions at all, so Req 17.6 was unmet in the running service. It reads
    // purchase + view history and excludes already-purchased fragrances.
    fragranceProfileDataSource: new PgFragranceProfileDataSource(pool, {
      suggestionEngine: new RulesBasedSuggestionEngine(),
      // Purchased fragrances from the customer's paid Shopify orders (task 44,
      // Req 17.1/17.6). Until now this defaulted to `EmptyShopifyFragranceSource`,
      // so purchases were always empty and the suggestion engine's
      // exclude-already-purchased rule excluded nothing. Order reading reuses the
      // migration client's own inclusion predicate, so "a paid order" means the
      // same thing here as when lifetime spend is derived.
      //
      // Only when an Admin token is configured; on a non-Shopify boot the
      // previous empty-source behaviour stands, which is the documented fail-safe
      // (Req 17.9 — empty, never an error). Wrapped so a slow or failing Shopify
      // read degrades this one field instead of the whole profile, with the
      // degradation logged because it can let an already-purchased fragrance
      // appear in suggestions.
      ...(shopifyPurchaseHistory ? { shopify: shopifyPurchaseHistory } : {}),
    }),
    portalVisitRecorder: new PgPortalVisitRecorder(pool),
    // Profile preference WRITES (task 31, Req 17.2/17.4/17.5). The profile could
    // be read and never written: `setFavourite`, `reconcileWishlist` and
    // `RecentlyViewedStore` had no production call site. Both of these delegate
    // to those existing implementations — the guards, the `ON CONFLICT DO
    // NOTHING` idempotence, the union semantics and the view sampling all stay
    // where they were written. Off-ledger: `customer_favourites`,
    // `customer_wishlist` and `customer_recently_viewed` only.
    preferenceStore: new PgProfilePreferenceStore(pool),
    recentlyViewedRecorder: new RecentlyViewedStore(pool),
    deviceTokenStore: new PgDeviceTokenStore(pool),
    // Real `POST /v1/redeem` handler (design.md route table; Req 3.2–3.11): the
    // append-only ledger repo, the atomic transactor, and the pg-boss discount-
    // code enqueuer (the queue was created above).
    // THE ATHOOR PRIVILEGE V4.0 member routes — only when the V4 rule version is
    // active and Admin access exists (codes are minted in Shopify).
    v4ConfirmDelivery: isV4Active()
      ? (orderId: string, deliveredAt: Date, by: string) => confirmV4DeliveryManually(pool, orderId, deliveredAt, by)
      : undefined,
    privilegeV4: isV4Active() && adminToken
      ? {
          db: pool,
          redeem: {
            repo: ledgerRepo,
            transactor,
            gateway: shopifyV4Gateway(async (query, variables) => ({
              data: await new ShopifyGraphqlTransport(config.shopify.shopDomain, adminToken).request(query, variables),
            })),
          },
        }
      : undefined,
    redeemDeps: {
      repo: ledgerRepo,
      transactor,
      enqueuer: new PgBossDiscountCodeEnqueuer(boss),
      // A failed display-cache enqueue is swallowed (the spend is committed), so
      // report it rather than letting it vanish (task 35).
      onCacheEnqueueError: (err, customerId) =>
        app.log.warn(
          { err, customerId },
          "redemption committed but the metafield-cache refresh could not be enqueued; " +
            "reconciliation will repair the display cache",
        ),
      // A committed spend changes the Balance → refresh the display cache
      // (Req 13.5a). Assigned below once the Admin token gate has run, so it is
      // undefined on a non-Shopify boot.
      get metafieldEnqueuer() {
        return metafieldEnqueuer;
      },
    },
    // Break-glass shared secret (server-side only, owner-equivalent) + individual
    // staff logins (Supabase JWT + mandatory TOTP + staff_members) when the
    // Management Console is enabled for this environment.
    adminAuthenticator: new CompositeAdminAuthenticator(
      config.staffConsole.enabled
        ? new SupabaseStaffAuthenticator({
            jwks: new HttpJwksSource(`${config.staffConsole.supabaseUrl}/auth/v1/.well-known/jwks.json`),
            issuer: `${config.staffConsole.supabaseUrl}/auth/v1`,
            directory: new PgStaffDirectory(pool),
          })
        : null,
      new SharedSecretAdminAuthenticator(config.admin.authSecret),
    ),
    consoleReads: config.staffConsole.enabled ? new PgConsoleReadSource(pool) : undefined,
    // Customer 360: Shopify read via the service's own Admin token (60 s cache) merged with the ledger.
    customer360: config.staffConsole.enabled
      ? new Customer360(
          consoleShopifyReader,
          new PgCustomer360Source(pool),
          new PgConsoleReadSource(pool),
        )
      : undefined,
    // Increment 3: executive analytics share the same Shopify reader (one 60 s cache, no extra client).
    // Increment 5: Owner staff management, idempotent/duplicate-guarded operations, Owner erasure (reuses audit, idempotency, redaction).
    staffOperationsEnabled: config.staffConsole.enabled && config.staffConsole.operationsEnabled,
    staffOps: config.staffConsole.enabled ? { admin: new PgStaffAdmin(pool, auditRecorder), guard: new OperationGuard(new PgIdempotencyStore(pool)), erasure: new CustomerErasure(pool, pgTransactor(pool as any), consoleShopifyReader) } : undefined,
    finance: config.staffConsole.enabled
      ? {
          configRaw: () => process.env.FINANCE_MODEL_CONFIG,
          ...(adminToken ? { discounts: shopifyDiscountReader((q, v) => new ShopifyGraphqlTransport(config.shopify.shopDomain, adminToken).request(q, v)) } : {}),
        }
      : undefined,
    executive: config.staffConsole.enabled ? new ExecutiveAnalytics(consoleShopifyReader, new PgExecutiveSource(pool), new PgConsoleReadSource(pool)) : undefined,
    consoleStatic: config.staffConsole.enabled
      ? { supabaseUrl: config.staffConsole.supabaseUrl!, supabaseAnonKey: config.staffConsole.supabaseAnonKey!, environmentLabel: config.shopify.shopDomain.includes("staging") ? "Staging" : "Live" }
      : undefined,
    // Adjustments/credits change the Balance → refresh the display cache
    // (Req 13.5a), using the same Admin-gated enqueuer.
    adminAdjustmentService: new LedgerAdminAdjustmentService({
      repo: ledgerRepo,
      audit: auditRecorder,
      transactor: adminTransactor,
      v4Active: isV4Active(),
      get metafieldEnqueuer() {
        return metafieldEnqueuer;
      },
    }),
    // Pg-backed admin read surfaces (Req 10.5/10.6). Without these the views
    // return empty results, which reads as "no data" rather than "not wired".
    adminCustomerLedgerSource: new PgAdminCustomerLedgerSource(pool),
    fraudReviewSource: new PgFraudReviewSource(pool),
    // Benefit-request fulfilment (task 41, Req 18.5/10.5/10.9). Task 30 made
    // `benefit_requests` rows real, and nothing read or advanced them — a member
    // could book a consultation that no member of staff would ever see. This is
    // the queue and the lifecycle. The status change and its audit record share
    // ONE transaction (the same pool-backed transactor the adjustment service
    // uses), so a transition can never exist unattributed.
    adminBenefitRequestService: new BenefitRequestService({
      store: new PgBenefitRequestStore(pool),
      audit: auditRecorder,
      transactor: adminTransactor,
    }),
    // Admin operations (Req 10.7/10.7a): reconciliation runs the real job;
    // migration is refused (the M0–M2 cutover is an operator script, since it
    // depends on the M0 export as its rollback anchor).
    adminOperationsService: new CallbackAdminOperationsService({
      audit: auditRecorder,
      runMigration: () => {
        throw new MigrationNotEnabledError();
      },
      runReconciliation: async () => {
        const metafieldWriter = reconciliationMetafieldWriter;
        if (!metafieldWriter) {
          // Same fail-safe gate as the scheduled job: without the Admin token
          // there is no writer to repair cache drift, so refuse rather than
          // report a run that could not do its job.
          throw new ReconciliationUnavailableError();
        }
        const result = await runReconciliation({ db: pool, transactor, metafieldWriter });
        return summarizeReconciliation(result);
      },
    }),
    // Digital Membership Card (task 19.2, Req 19.5/19.6). Signs/verifies with
    // the DEDICATED membership signing key from secrets/env (never another
    // secret); reads the customer's tier read-only from the `customers` row.
    // When the key is unset the service is unavailable and the surface fails
    // closed.
    membershipCredentialService: new DefaultMembershipCredentialService(
      config.membership.signingKey,
      new PgMembershipTierSource(pool),
    ),
    // Admin analytics (task 17.3, Req 20) reads the materialized views through
    // the Pg data source; the pure metric core is unchanged.
    // Analytics refreshes ON DEMAND when the aggregates are stale (task 24,
    // Req 20.3) instead of on an hourly cron a sleeping host cannot fire. The
    // hook is non-fatal: a failed refresh still serves the current views with
    // their true `computedAt`.
    analyticsService: new CachedAggregateAnalyticsService(new PgAnalyticsDataSource(pool), {
      refreshIfStale: createStaleAnalyticsRefresher({
        db: pool,
        onError: (err) => app.log.warn({ err }, "lazy analytics refresh failed; serving current aggregates"),
      }),
    }),
    // Read-only scheduling health on /health so a monitor can spot a schedule
    // that has stopped firing (previously a silent failure).
    dueWorkStatus: new PgDueWorkStatusSource(pool),
    // Read-only backup health on /health (task 29). Supabase Free provides no
    // automated backups and no PITR, so protection is a daily encrypted logical
    // dump taken by `.github/workflows/backup.yml`, which records each success in
    // `backup_runs` (migration 1785600000000_create-backup-runs). Publishing the
    // age of the newest dump is what turns "backups stopped weeks ago" from a
    // discovery made during an incident into an alert the keep-alive watchdog can
    // raise the next morning.
    backupStatus: new PgLatestBackupSource(pool),
    // Market-config drift (task 32). The owner's decision is that the hardcoded
    // constants stay the MVP source of truth and the rule-set tables remain the
    // forward path for a second market. That leaves two representations of the
    // same rules with only one obeyed, so the deviation is machine-checked here
    // rather than only written down: this reads the configured rows through the
    // EXISTING provider — read-only, no engine decision depends on it — and
    // reports on /health whether they still match the constants.
    marketConfigDrift: new ProviderMarketConfigDriftSource(new DbMarketConfigProvider(pool)),
    // Channel reachability (task 42, A19). `tokenVerifier` is deliberately left
    // unwired below, so no Customer Account API bearer token can ever be
    // verified and `channel: "app"` is unreachable — every production request is
    // `web`. The `false` here is not a guess: it is the same fact as the absent
    // verifier, and a boot-wiring test fails if a verifier is wired without
    // updating it. What this publishes is the trap that follows — an
    // app-exclusive benefit or reward would be grantable to NOBODY, silently.
    channelReachability: new DbChannelReachabilitySource(pool, false),
    // Referral attribution (task 25, Req 2.9/11.8). Shopify's customers/create
    // payload carries no referral field, so the friend submits their code
    // through the signed App Proxy surface; this is what finally gives the
    // referral engine a production call site.
    referralDeps: {
      repo: ledgerRepo,
      transactor,
      db: pool,
      // `shareUrl` is built server-side from THIS domain (task 11.1, Req 10.11/
      // 10.13), so the link format is not a literal in a theme asset. Threaded from
      // config rather than left to the module default: a dependency constructed but
      // not forwarded is exactly the defect that left `portalCatalogSource`
      // answering 502 in production until task 9.1.
      // Use the public branded storefront domain for share URLs (Req 10.11/10.13).
      // SHOPIFY_STOREFRONT_DOMAIN overrides SHOPIFY_SHOP_DOMAIN when set, so
      // customers share myathoorlondon.co.uk rather than the internal .myshopify.com.
      shareDomain: config.shopify.storefrontDomain,
      // A rewarded claim credits the REFERRER +150, so their display cache must
      // be refreshed after the commit (task 35, Req 13.5a). Same Admin-gated
      // lazy getter as the other consumers, so a non-Shopify boot still works.
      get metafieldEnqueuer() {
        return metafieldEnqueuer;
      },
    },
  });

  // The purchase-history source was built before the app so the profile data
  // source could be constructed eagerly; bind its degradation reporter now that
  // a logger exists. A degraded read means suggestions may include a fragrance
  // the member already owns for that request, so it is logged at warn rather than
  // swallowed (task 44).
  purchaseHistoryDegraded = (err, customerId) =>
    app.log.warn(
      { err, customerId },
      "purchased-fragrance read from Shopify degraded to empty; suggestions may include an " +
        "already-purchased product for this request",
    );

  // Recurring jobs are driven by DUE WORK derived from `scheduled_runs`, not by
  // pg-boss cron (task 24). Verified in pg-boss@10.4.2: a cron window that
  // elapses while the process is asleep is skipped silently and never replayed,
  // so on a host that spins down when idle the daily scans effectively never
  // ran. Persisting each job's cadence turns a missed window into deferred work
  // that is claimed on the next wake. The domain schedulers below are registered
  // through the identical `schedule(name, cron, handler)` contract and are
  // unchanged; only this adapter differs.
  inventoryLog = (e) => app.log.info(e, "inventory pool");
  const scheduler = new DueWorkScheduler(boss, pool, { intervalsByJob: { [REWARD_CHECKOUT_EXPIRY_JOB]: 3600, [INVENTORY_SWEEP_JOB]: INVENTORY_SWEEP_SECONDS } });

  // ------------------------------------------------------------------------
  // Admin-dependent wiring (gated on the Shopify Admin API token).
  //
  // The discount-code + metafield-cache workers and the reconciliation
  // scheduler all need to reach the Shopify Admin API, whose transport is
  // constructed from `shopDomain` + `adminApiToken`. We construct them ONLY when
  // the token is present; otherwise we skip and warn (fail-safe boot). We do NOT
  // stub a fake Admin client.
  // ------------------------------------------------------------------------
  const shopDomain = config.shopify.shopDomain;
  const adminApiToken = adminToken;

  // The metafield-cache enqueuer (declared above) is threaded into the webhook
  // worker, the redemption spend, the admin adjustment/credit paths and the
  // failed-redemption reversal so that ANY balance change refreshes the
  // customer's cache in near real time (Req 13.1/13.5a). It is left undefined
  // when the Admin token is absent (no worker exists to consume the job); the
  // reconciliation job is then the safety net.
  if (adminApiToken) {
    // (C) Discount-code generation worker (Req 3.5/3.6, Property 10). Mints the
    // single-use, customer-bound code via the Admin GraphQL API through the
    // rate-limit-aware gateway. Runs off the request path (Req 13.2). The queue
    // itself was created unconditionally above so the redeem route can enqueue.
    const discountGateway = new ShopifyAdminGateway(
      new ShopifyGraphqlAdminClient(shopDomain, adminApiToken),
    );
    await registerDiscountCodeWorker(
      boss,
      {
        gateway: discountGateway,
        repo: ledgerRepo,
        transactor,
        db: pool,
        // A compensating reversal credits the customer back, so refresh the
        // display cache for that change too (Req 13.5a).
        get metafieldEnqueuer() {
          return metafieldEnqueuer;
        },
      },
      DISCOUNT_CODE_JOB,
    );

    // (D) Metafield-cache worker (Req 13.1/15.5). Writes the `loyalty.*` display
    // metafields via the Admin GraphQL API; the writer is non-fatal (the ledger
    // stays authoritative) and preserves last-known-good on failure (Req 15.6).
    await boss.createQueue(METAFIELD_CACHE_JOB);
    const metafieldWriter = new MetafieldCacheWriter(
      new ShopifyGraphqlMetafieldClient(shopDomain, adminApiToken, undefined, { alignWithDefinitions: true }),
      { recorder: metafieldFailures },
    );
    // Shared with the admin-triggered reconciliation operation (Req 10.7) so an
    // on-demand run repairs metafield drift exactly like the scheduled job.
    reconciliationMetafieldWriter = metafieldWriter;
    await registerMetafieldCacheWorker(boss, { writer: metafieldWriter, db: pool });

    // Real-time cache refresh after any balance-affecting webhook (Req 13.1):
    // only meaningful now that the worker above exists to consume the jobs.
    metafieldEnqueuer = new PgBossMetafieldCacheEnqueuer(boss);

    // (E) Reconciliation scheduler (Req 1.7/13.7). Recomputes cached
    // balances/tiers from the ledger and repairs metafield-cache drift — so it
    // needs the metafield writer and is therefore Admin-gated too.
    await registerReconciliationJob(scheduler, {
      db: pool,
      transactor,
      metafieldWriter,
      // Property 17 watchdog (Req 1.3a). A positive ledger entry with no backing
      // lot means the member can never redeem those points, and reconciliation
      // cannot repair it (it recomputes remainders of lots that exist). Log at
      // ERROR with the affected ids so it is actionable: the remedy is the
      // reviewed operator script `scripts/backfill-missing-point-lots.mjs`.
      // This exists because exactly that damage went unnoticed for two tasks —
      // see docs/ops/dashboard-audit.md §3.1.
      onUnbackedCredits: (unbacked) =>
        app.log.error(
          {
            count: unbacked.length,
            pointsAffected: unbacked.reduce((sum, u) => sum + u.points, 0),
            entries: unbacked.map((u) => ({
              ledgerEntryId: u.ledgerEntryId,
              shopifyCustomerId: u.shopifyCustomerId,
              entryType: u.entryType,
              points: u.points,
            })),
          },
          "Property 17 violation: positive ledger entries have no backing point_lot, so those " +
            "points are unspendable. Run scripts/backfill-missing-point-lots.mjs (dry run first).",
        ),
    });
  } else {
    app.log.warn(
      "SHOPIFY_ADMIN_API_TOKEN is not configured: skipping the discount-code worker, " +
        "the metafield-cache worker, real-time metafield refresh, and the reconciliation " +
        "scheduler (fail-safe boot for non-Shopify/local runs). No fake Admin client is " +
        "stubbed; once a token is configured the reconciliation job is the periodic cache " +
        "safety net.",
    );
  }

  // Lazy-enrollment gate — deliberately OUTSIDE the Admin-token block above.
  //
  // THIS WAS A DEFECT. The gate was originally constructed inside
  // `if (adminApiToken)`, alongside the discount-code and metafield-cache
  // workers. Those genuinely need an Admin token, because their transport is
  // built from it. LazyEnrollmentGate does not: its dependencies are the ledger
  // repository and the transactor, and it makes no Shopify call of any kind
  // (see enrollment/ensureCustomerEnrollment.ts — it issues SQL only). Nesting
  // it there meant `ENROLLMENT_LAZY_FALLBACK_ENABLED=true` was SILENTLY INERT on
  // any boot without an Admin token: the operator sets the flag, the config
  // parses it, `lazyFallbackEnabled` is true, and no enroller is ever built. The
  // symptom is the one this flag exists to fix — a verified customer still 401s
  // — so the failure impersonates the bug.
  //
  // The condition is now `shouldWireLazyEnrollment` (src/bootWiring.ts), which
  // is unit-tested to depend on the enrollment flag and nothing else. `/health`
  // publishes `runtime.lazyEnrollerWired`, reporting whether this assignment
  // actually happened rather than merely what the flag says.
  if (shouldWireLazyEnrollment(config)) {
    lazyEnroller = new LazyEnrollmentGate({
      repo: ledgerRepo,
      transactor,
      enabled: true,
      onEnrollmentError: (err, shopifyCustomerId) =>
        app.log.warn(
          { err, shopifyCustomerId },
          "lazy enrollment failed; request degraded to 401 (identity unresolvable)",
        ),
    });
  }

  // (A) Webhook processing: consume the `webhook.process` hand-off queue and
  // dispatch each verified/deduped event to its existing earning/clawback
  // handler (customers/create, orders/paid, refunds/create, orders/cancelled).
  // The handlers only append to the immutable ledger; when the metafield
  // enqueuer is wired (Admin token present), a balance-affecting outcome also
  // enqueues a cache refresh for the affected customer (Req 13.1). The queue was
  // created above.
  const verifyManualCancellation = liveDraftCancellation && adminApiToken
    ? shopifyManualCancellationVerifier(await adminApiToken(), shopDomain)
    : undefined;
  // THE ATHOOR PRIVILEGE — delivery privilege (default OFF). Needs Admin access
  // (free-shipping codes + customer metafield); its own retried queue.
  let deliveryPrivilegeEnqueuer: PgBossDeliveryPrivilegeEnqueuer | undefined;
  if (config.deliveryPrivilegeEnabled && adminApiToken) {
    await boss.createQueue(DELIVERY_PRIVILEGE_JOB);
    await registerDeliveryPrivilegeWorker(boss, {
      api: new ShopifyGraphqlTransport(shopDomain, adminApiToken),
      db: pool,
    });
    deliveryPrivilegeEnqueuer = new PgBossDeliveryPrivilegeEnqueuer(boss);
  }
  // THE ATHOOR PRIVILEGE V4.0 — birthday complimentary standard UK delivery (default OFF).
  const birthdayDeliveryReq = isV4Active() && adminApiToken
    ? (() => { const t = new ShopifyGraphqlTransport(shopDomain, adminApiToken); return async (query: string, variables: Record<string, unknown>) => ({ data: await t.request(query, variables) }); })()
    : undefined;
  const birthdayDeliveryGw = birthdayDeliveryReq && (birthdayDeliveryEnabled() || /^\d+$/.test(process.env.BIRTHDAY_OFFER_VERIFY_CUSTOMER ?? ""))
    ? shopifyBirthdayDeliveryGateway(birthdayDeliveryReq, birthdayDeliveryMaxShippingGbp())
    : undefined;
  await registerWebhookProcessingWorker(boss, {
    inventory: inventoryService,
    onInventoryError: (err, topic) => app.log.warn({ err, topic }, "inventory pool webhook intake failed; the sweep will converge"),
    deliveryPrivilege: deliveryPrivilegeEnqueuer,
    birthdayDelivery: birthdayDeliveryGw && birthdayDeliveryEnabled()
      ? async (shopifyCustomerId) => { await releaseBirthdayDelivery(birthdayDeliveryGw, new Date(), shopifyCustomerId); }
      : undefined,
    // Hides a used birthday code in the account (on with the birthday reward itself).
    birthdayRedemption: birthdayDeliveryReq && birthdayRewardEnabled()
      ? (() => { const gw = shopifyBirthdayRedemptionGateway(birthdayDeliveryReq); return (order: PaidOrderEvidence) => markBirthdayRedeemed(gw, order); })()
      : undefined,
    cancelManualReward: verifyManualCancellation
      ? job => handleManualDraftDeleted(job, { repo: ledgerRepo, transactor, query: pool, verifyCancellation: verifyManualCancellation, shopDomain })
      : undefined,
    repo: ledgerRepo,
    transactor,
    // Advance `webhook_events.status`/`processed_at` once dispatch completes so
    // the dedupe table records outcome as well as receipt (task 23). The same
    // Pg store that recorded receipt records the outcome; writes are best-effort
    // and never fail the already-committed ledger work.
    outcomeRecorder: webhookEventStore,
    // Referral wiring for the webhook path (task 25). Both run inside the
    // handler's own transaction, so a referral effect is atomic with the earning
    // that triggered it.
    //   - signup: give the new member their own shareable code (design's
    //     `customers/create` → "create `referral_code`"). Idempotent.
    //   - orders/paid: advance the referral stage, crediting the referrer +250
    //     on the friend's FIRST paid purchase (Req 2.10/11.9).
    ensureReferralCode: async (customerId, tx) => {
      await assignReferralCode(tx, customerId);
    },
    advanceReferralStage: async (args, tx) => {
      const outcome = await awardReferralFirstPurchase(
        ledgerRepo,
        {
          referredCustomerId: args.referredCustomerId,
          isFirstPaidPurchase: args.isFirstPaidPurchase,
          sourceEventId: args.sourceEventId,
        },
        tx,
      );
      // Report the credited REFERRER so the worker can refresh THEIR display
      // cache after the order transaction commits (task 35, Req 13.5a). The
      // referrer is not the buyer, so the buyer's refresh never covered them.
      // Every non-awarding outcome reports null and enqueues nothing.
      return outcome.status === "rewarded" ? { referrerId: outcome.referrerId } : null;
    },
    metafieldEnqueuer,
    compliance: { db: pool, log: app.log, autoRedact: config.staffConsole.complianceAutoRedact ? { transactor: pgTransactor(pool as any) } : undefined },
    onCacheEnqueueError: (err, customerId) =>
      app.log.warn(
        { err, customerId },
        "balance change committed but the metafield-cache refresh could not be enqueued; " +
          "reconciliation will repair the display cache",
      ),
  });

  if (liveDraftCancellation) {
    if (cancellationReady) app.log.info("Live rewards cancellation subscription verified");
    else app.log.error("Live rewards cancellation setup could not be verified");
  }

  // (B) Daily expiry: FULL scan + pre-expiry notification sweep (Req 5.2–5.5).
  // Now that the `pre_expiry_notifications` migration exists, we wire the FULL
  // `registerExpiryScan` (scan + sweep), replacing the previous scan-only
  // wiring. The sweep enqueues `preExpiryEmail` jobs via the pg-boss notifier;
  // the ESP worker below consumes them (defaulting to the safe logging provider
  // when no real ESP is configured). Create the notification queue before
  // publishing to or consuming from it.
  await boss.createQueue(PRE_EXPIRY_NOTIFY_JOB);
  await registerPreExpiryEmailWorker(boss, { provider: new LoggingEmailProvider() });
  // D-5: under V4 new points never expire and legacy points are frozen at the
  // switch (scripts/v4/freeze-legacy-expiry.sql), so the expiry scan is not run.
  if (isV4Active()) {
    await scheduler.schedule(EXPIRY_SCAN_JOB, "0 2 * * *", async () => {
      app.log.info("expiry scan skipped: THE ATHOOR PRIVILEGE V4.0 — points do not expire (D-5)");
    });
  } else {
    await registerExpiryScan(scheduler, {
      expiry: { repo: ledgerRepo, transactor },
      preExpiry: { transactor, notifier: new PgBossPreExpiryNotifier(boss) },
    });
  }

  // (B2) THE ATHOOR PRIVILEGE V4.0 maturity: pending earnings become available
  // once Shopify shows the order delivered and the 30-day return window after
  // delivery has passed; first-order referrals are decided at the same moment.
  if (isV4Active() && adminApiToken) {
    const transport = new ShopifyGraphqlTransport(shopDomain, adminApiToken);
    const runMaturity = async () => {
      const result = await runV4Maturity({
        repo: ledgerRepo,
        transactor,
        delivery: shopifyDeliveryEvidence(transport),
      });
      app.log.info({ v4Maturity: { ...result, credited: result.credited.length } }, "V4 maturity run completed");
      for (const customerId of new Set(result.credited)) {
        await metafieldEnqueuer?.enqueueMetafieldCache({ customerId }).catch(() => undefined);
      }
    };
    await scheduler.schedule(V4_MATURITY_JOB, V4_MATURITY_CRON, runMaturity);
    // Birthday £6.75 one-bottle code (D-9): issues codes only; no email is sent. Off by default.
    if (birthdayRewardEnabled()) {
      const req = async (query: string, variables: Record<string, unknown>) => ({ data: await transport.request(query, variables) });
      const v4gw = shopifyV4Gateway(req);
      const withDelivery = birthdayDeliveryEnabled() ? birthdayDeliveryGw : undefined;
      await scheduler.schedule(BIRTHDAY_JOB, "30 6 * * *", async () => {
        const r = await runBirthdayRewards({ transactor, gateway: { ...shopifyBirthdayGateway(req, (skus) => v4gw.eligibleVariants(skus)), delivery: withDelivery } });
        app.log.info({ v4Birthday: r }, "V4 birthday rewards run completed");
      });
      if (withDelivery) {
        // Ends each member's complimentary delivery after its first use or at the end of the window.
        await scheduler.schedule(BIRTHDAY_DELIVERY_JOB, "*/10 * * * *", async () => {
          const r = await releaseBirthdayDelivery(withDelivery);
          if (r.checked) app.log.info({ v4BirthdayDelivery: r }, "V4 birthday delivery release completed");
        });
      }
      // Owner-requested, calculation-only verification on the test account (no order, no payment).
      const verifyCustomer = (process.env.BIRTHDAY_OFFER_VERIFY_CUSTOMER ?? "").trim();
      if (/^\d+$/.test(verifyCustomer) && birthdayDeliveryGw) {
        void (async () => {
          const variants = await v4gw.eligibleVariants(singleBottleRules.map((r) => r.sku));
          await verifyBirthdayOffer({ request: req, delivery: birthdayDeliveryGw, eligibleVariantGids: variants.map((v) => v.gid), shopifyCustomerId: verifyCustomer, maxShippingGbp: birthdayDeliveryMaxShippingGbp(), cleanupAll: process.env.BIRTHDAY_OFFER_VERIFY_CLEANUP === "all", log: (line) => app.log.info(line, "Birthday offer verification") });
        })().catch((e) => app.log.error({ birthdayOfferVerification: true, error: String(e) }, "Birthday offer verification failed"));
      }
    }
  }
  // Abandoned reward checkouts: release unpaid holds after REWARD_CHECKOUT_HOLD_HOURS
  // (default 48). Runs only where the guarded checkout itself is live.
  if (checkoutGateway) {
    const holdHours = rewardCheckoutHoldHours();
    await scheduler.schedule(REWARD_CHECKOUT_EXPIRY_JOB, "20 * * * *", async () => {
      const confirmDeleted = verifyManualCancellation
        ? async (draftId: string) => {
            const numeric = draftId.split("/").pop();
            const released = await handleManualDraftDeleted(
              { topic: "draft_orders/delete", shopDomain, payload: { id: numeric }, webhookId: `expiry-fallback:${draftId}` } as never,
              { repo: ledgerRepo, transactor, query: pool, verifyCancellation: verifyManualCancellation, shopDomain },
            );
            return released !== undefined;
          }
        : undefined;
      const results = await releaseExpiredRewardCheckouts(transactor, checkoutGateway, holdHours, {
        record: async (r) => {
          await auditRecorder.record({
            adminUserId: "system:reward-checkout-expiry",
            operationType: "reconciliation",
            affectedCustomerId: r.customerId,
            detail: { action: "reward_checkout_expiry", draftId: r.draftId, outcome: r.outcome, reason: r.reason, holdHours },
          });
        },
      }, new Date(), confirmDeleted);
      if (results.length) app.log.info({ rewardCheckoutExpiry: results.map((r) => ({ outcome: r.outcome, reason: r.reason })) }, "reward checkout expiry run");
    });
  }
  // Shared bottle pool sweep: catches anything a webhook missed (dispatches, Shopify-admin edits, lost deliveries).
  if (inventoryDeps) {
    const deps = inventoryDeps;
    await scheduler.schedule(INVENTORY_SWEEP_JOB, "*/5 * * * *", async () => { await runRebalance(deps, "sweep"); });
  }
  // Retire the analytics cron entry left in `pgboss.schedule` by earlier deploys.
  // This is what stops new jobs being published onto a queue nothing consumes any
  // more (the refresh is read-triggered). Idempotent: a no-op once removed.
  //
  // The `refreshAnalyticsAggregates` QUEUE REGISTRATION itself is deliberately
  // left in place. It is inert — no publisher, no consumer — and pg-boss v10
  // partitions job storage per queue, so tearing the registration down at boot is
  // more invasive than the tidiness is worth. Any job stranded on it by the old
  // cron is cleaned up operationally, not by application code.
  await boss.unschedule(ANALYTICS_REFRESH_JOB);
  // Daily retention purge of operational records (processed webhook_events > 90 days,
  // idempotency_keys > 7 days). Counts only are logged.
  await registerRetentionPurgeJob(scheduler, {
    db: pool,
    onResult: (result) => app.log.info({ retentionPurge: result }, "retention purge completed"),
  });

  // (F) Analytics aggregates are NO LONGER refreshed on a schedule (task 24).
  // They have a single consumer — an admin opening the view — so the refresh is
  // demand-driven via the `refreshIfStale` hook wired into the analytics service
  // above. That removes a schedule a sleeping host cannot fire reliably and makes
  // the figures fresh as of the request rather than up to an hour stale
  // (Req 20.3, 20.6).

  // (G) Due-work ticker: claim and enqueue whatever is due, immediately on boot
  // and then periodically while the process is awake (task 24). The boot pass is
  // what recovers work missed while the host slept.
  const dueWorkTicker = await startDueWorkTicker({
    db: pool,
    boss,
    onTick: (enqueued) => {
      if (enqueued.length > 0) {
        app.log.info({ enqueued }, "due work claimed and enqueued");
      }
    },
    onError: (err) => app.log.error({ err }, "due-work evaluation failed; will retry on the next tick"),
  });

  const close = async (signal: string): Promise<void> => {
    app.log.info({ signal }, "shutting down");
    dueWorkTicker.stop();
    await app.close();
    await boss.stop();
    await auditPool?.end();
    await pool.end();
    process.exit(0);
  };
  process.on("SIGINT", () => void close("SIGINT"));
  process.on("SIGTERM", () => void close("SIGTERM"));

  try {
    await app.listen({ port: config.port, host: "0.0.0.0" });
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

void main();
