export const MINIMUM_VOUCHER_PENCE = 500;

export class InvalidVoucherAmountError extends Error {
  constructor(
    readonly code: "invalid_voucher_amount" | "voucher_below_minimum" | "voucher_amount_mismatch",
    message: string,
  ) {
    super(message);
    this.name = "InvalidVoucherAmountError";
  }
}

export function validateVoucherAmount(value: number | string): number {
  const decimal = /^(\d{1,6})(?:\.(\d{1,2}))?$/.exec(String(value));
  if (!decimal) {
    throw new InvalidVoucherAmountError(
      "invalid_voucher_amount", "Enter a GBP amount with up to two decimal places.",
    );
  }
  const pence = Number(decimal[1]) * 100 + Number((decimal[2] ?? "").padEnd(2, "0"));
  if (pence < MINIMUM_VOUCHER_PENCE) {
    throw new InvalidVoucherAmountError("voucher_below_minimum", "Rewards can be redeemed from £5.");
  }
  return pence;
}
