// Run before starting the dedicated staging deployment or migrating its database.
// This checks configuration only and never prints credentials or opens a connection.
const stagingDomain = "athoor-loyalty-staging.myshopify.com";
const stagingDatabaseRef = "zgmdosehusllotkpdshw";
// The dedicated staging app ("Athoor Loyalty QA Staging"). Public, non-secret.
const stagingAppClientId = "1699ae99f173e027ea8d1f205ee348d9";

function validateStagingConfig(env) {
  if (env.SHOPIFY_SHOP_DOMAIN !== stagingDomain || env.SHOPIFY_STOREFRONT_DOMAIN !== stagingDomain) {
    throw new Error("Set both Shopify domains explicitly to the My Athoor staging store.");
  }
  if (env.NODE_ENV !== "production" || env.REQUIRE_HTTPS !== "true" || env.PGSSL !== "true") {
    throw new Error("Hosted staging requires NODE_ENV=production, REQUIRE_HTTPS=true and PGSSL=true.");
  }
  // Environment isolation: staging must use ONLY its own app's credentials.
  // A static Admin token cannot be attributed to an app here, so it is refused
  // (it previously carried another app's broader permissions).
  if (env.SHOPIFY_ADMIN_API_TOKEN?.trim()) {
    throw new Error("Remove SHOPIFY_ADMIN_API_TOKEN: staging mints its own tokens from the staging app's client credentials.");
  }
  if (env.SHOPIFY_CLIENT_ID !== stagingAppClientId || !env.SHOPIFY_CLIENT_SECRET?.trim()) {
    throw new Error("Bind SHOPIFY_CLIENT_ID (the staging app) and SHOPIFY_CLIENT_SECRET.");
  }
  if (!env.SHOPIFY_APP_PROXY_SECRET?.trim()) {
    throw new Error("Bind the staging app proxy secret.");
  }

  let database;
  try {
    database = new URL(env.DATABASE_URL);
  } catch {
    throw new Error("Set DATABASE_URL from the staging Supabase project.");
  }
  const isDirectHost = database.hostname === `db.${stagingDatabaseRef}.supabase.co`;
  const isStagingPooler = database.hostname.endsWith(".pooler.supabase.com")
    && database.username.endsWith(`.${stagingDatabaseRef}`);
  if (
    !["postgres:", "postgresql:"].includes(database.protocol)
    || !(isDirectHost || isStagingPooler)
    || !["", "5432"].includes(database.port)
    || !database.username
    || !database.password
  ) {
    throw new Error("Use the athoor-staging PostgreSQL direct or session-pooler connection on port 5432.");
  }
  if (
    database.hash
    || database.searchParams.get("sslmode") !== "verify-full"
    || Array.from(database.searchParams.keys()).length !== 1
  ) {
    throw new Error("Use a staging DATABASE_URL with sslmode=verify-full as its only query parameter.");
  }
}

try {
  validateStagingConfig(process.env);
  console.log("Staging configuration targets match. App installation and credential access still require verification.");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
