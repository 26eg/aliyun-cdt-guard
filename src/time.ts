export const BILLING_TIME_ZONE = "Asia/Shanghai";

export function normalizeDisplayTimeZone(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const value = input.trim();
  if (value === "local") return value;
  if (!/^[A-Za-z][A-Za-z0-9_+/-]{0,99}$/.test(value)) return null;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return value;
  } catch {
    return null;
  }
}

const billingTime = new Intl.DateTimeFormat("sv-SE", {
  timeZone: BILLING_TIME_ZONE,
  dateStyle: "short",
  timeStyle: "medium",
});

export function formatBillingTime(time: number): string {
  return billingTime.format(time) + " UTC+8";
}
