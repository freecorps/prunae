/** RouterPlus Pass covers a single model. Other IDs and routing policies use prepaid credit. */
export const ROUTERPLUS_MODEL = "deepseek/deepseek-v4.1-flash-1214";
export const ROUTERPLUS_URL = "https://api.routerplus.com/v1";
export const ROUTERPLUS_SECRET = "ROUTERPLUS_API_KEY";

// https://app.routerplus.com/docs/pricing — monthly usage valued at peak list prices.
export const ROUTERPLUS_PLANS = {
  pass: { label: "Pass", concurrency: 5, monthlyUsd: 125, rpm: 60, tpm: 6_000_000, price: 5 },
  "pass-plus": { label: "Pass Plus", concurrency: 10, monthlyUsd: 260, rpm: 120, tpm: 12_000_000, price: 10 },
  "pass-max": { label: "Pass Max", concurrency: 20, monthlyUsd: 1500, rpm: 300, tpm: 30_000_000, price: 50 },
} as const;

export type RouterPlusPlan = keyof typeof ROUTERPLUS_PLANS;

export function routerPlusPlan(id: string | undefined) {
  return id && Object.hasOwn(ROUTERPLUS_PLANS, id) ? ROUTERPLUS_PLANS[id as RouterPlusPlan] : undefined;
}
