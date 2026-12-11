/**
 * Staging TLS bootstrap.
 *
 * NODE_EXTRA_CA_CERTS is read by Node.js at process startup from the CLI
 * environment. Some hosting platforms (e.g. Render) inject environment
 * variables AFTER the Node process is forked, so the built-in mechanism
 * never sees the value. This module replicates the same behaviour
 * synchronously at the first import, before any pg / pg-boss connection is
 * opened, by patching tls.createSecureContext to prepend the extra CA.
 *
 * Safe to import in test: when NODE_EXTRA_CA_CERTS is unset or the file
 * does not exist the patch is a no-op.
 */
import { readFileSync, existsSync } from "node:fs";
import tls from "node:tls";

const caPath = process.env.NODE_EXTRA_CA_CERTS;
if (caPath && existsSync(caPath)) {
  try {
    const extraCA = readFileSync(caPath, "utf8");
    const original = tls.createSecureContext.bind(tls);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (tls.createSecureContext as any) = (options?: tls.SecureContextOptions) => {
      const existing = Array.isArray(options?.ca)
        ? options!.ca
        : options?.ca
          ? [options!.ca]
          : [];
      return original({ ...options, ca: [...existing, extraCA] });
    };
  } catch {
    // Non-fatal: log and continue; the connection will fail with the
    // original certificate error rather than crashing here.
    process.stderr.write(
      `[tls-bootstrap] Could not read NODE_EXTRA_CA_CERTS at ${caPath}\n`,
    );
  }
}
