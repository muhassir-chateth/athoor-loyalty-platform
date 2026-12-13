/**
 * Management Suite Increment 5: staff changes (role, activation, addition) are audited as `staff_change`.
 * Additive: widens admin_audit_log.operation_type. `down` refuses if any staff_change record exists
 * (the audit trail is immutable). The list is written literally (no SQL interpolation).
 */
import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";
export const shorthands: ColumnDefinitions | undefined = undefined;
/** The audit vocabulary AFTER this migration (kept in step with AUDIT_OPERATION_TYPES). */
const AUDIT_TYPES = [
  "adjustment",
  "manual_credit",
  "migration",
  "reconciliation",
  "benefit_request",
  "customer_redaction",
  "staff_change",
] as const;
void AUDIT_TYPES;
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`ALTER TABLE admin_audit_log DROP CONSTRAINT IF EXISTS admin_audit_log_operation_type_check;`);
  pgm.sql(`ALTER TABLE admin_audit_log ADD CONSTRAINT admin_audit_log_operation_type_check
    CHECK (operation_type IN ('adjustment', 'manual_credit', 'migration', 'reconciliation', 'benefit_request', 'customer_redaction', 'staff_change'));`);
}
export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`DO $$ DECLARE n integer; BEGIN SELECT COUNT(*) INTO n FROM admin_audit_log WHERE operation_type = 'staff_change';
    IF n > 0 THEN RAISE EXCEPTION 'Cannot narrow admin_audit_log.operation_type: % staff_change record(s) exist and the audit trail is immutable.', n; END IF; END $$;`);
  pgm.sql(`ALTER TABLE admin_audit_log DROP CONSTRAINT IF EXISTS admin_audit_log_operation_type_check;`);
  pgm.sql(`ALTER TABLE admin_audit_log ADD CONSTRAINT admin_audit_log_operation_type_check
    CHECK (operation_type IN ('adjustment', 'manual_credit', 'migration', 'reconciliation', 'benefit_request', 'customer_redaction'));`);
}
