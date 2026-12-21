import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type Stripe from "stripe";
import { createStripeWalletAdapter } from "../src";
import {
  clearStripeWalletHealthLog,
  createStripeWalletHealthChecks,
  type StripeWalletHealthCheckName,
} from "../src/health";

beforeEach(() => clearStripeWalletHealthLog());
afterEach(() => clearStripeWalletHealthLog());

const run = async (name: StripeWalletHealthCheckName) => {
  const check = createStripeWalletHealthChecks({ graceMs: 0 }).find(
    (entry) => entry.name === name,
  );
  if (!check) throw new Error(`no check ${name}`);
  return check.check();
};

const adapter = (create: () => Promise<unknown>) =>
  createStripeWalletAdapter({
    stripe: {
      checkout: { sessions: { create } },
      paymentIntents: {
        retrieve: async () => {
          throw Object.assign(new Error("connect ECONNREFUSED"), {
            type: "StripeConnectionError",
          });
        },
      },
    } as unknown as Stripe,
    webhookSecret: "whsec_test",
  });

const deposit = {
  amountCents: 1_000,
  cancelUrl: "https://example.test/cancel",
  ownerId: "owner",
  successUrl: "https://example.test/done",
  userSub: "user",
};

const stripeError = (type: string, message: string) =>
  Object.assign(new Error(message), { name: type, type });

describe("Stripe wallet health", () => {
  test("quiet is never broken: with nothing recorded, every check passes", async () => {
    const checks = createStripeWalletHealthChecks({ graceMs: 0 });
    expect(checks.map((check) => check.name)).toEqual([
      "wallet_stripe_checkout",
      "wallet_stripe_webhooks",
      "wallet_stripe_reconcile",
    ]);
    for (const check of checks) {
      expect((await check.check()).status).toBe("pass");
      expect(check.describe?.source).toBe("@absolutejs/wallet-stripe");
    }
  });

  test("a refused API key fails deposits at once", async () => {
    const wallet = adapter(async () => {
      throw stripeError("StripeAuthenticationError", "Invalid API Key provided");
    });
    await expect(wallet.createFundingCheckout(deposit)).rejects.toThrow();
    const result = await run("wallet_stripe_checkout");
    expect(result.status).toBe("fail");
    expect(result.message).toBe(
      "Opening a deposit checkout failed: Stripe refuses the API key",
    );
  });

  test("deposits outside the wallet's policy are the adapter working", async () => {
    const wallet = adapter(async () => ({ id: "cs_1", url: "https://x" }));
    await expect(
      wallet.createFundingCheckout({ ...deposit, amountCents: 1 }),
    ).rejects.toThrow("outside policy");
    await wallet.createFundingCheckout(deposit);
    const result = await run("wallet_stripe_checkout");
    expect(result.status).toBe("pass");
    expect(result.observed?.failures).toBe(0);
  });

  test("a refund Stripe can't look up warns on deposit events", async () => {
    const wallet = adapter(async () => ({ id: "cs_1", url: "https://x" }));
    await expect(
      wallet.normalizeEvent({
        data: {
          object: { amount: 100, payment_intent: "pi_1", status: "succeeded" },
        },
        id: "evt_1",
        type: "refund.created",
      } as unknown as Stripe.Event),
    ).rejects.toThrow();
    const result = await run("wallet_stripe_webhooks");
    expect(result.status).toBe("warn");
    expect(result.message).toBe(
      "Handling a Stripe wallet event failed 1 time in the last 15 min: Stripe can't be reached",
    );
  });

  test("checks can be left out and described differently", () => {
    const checks = createStripeWalletHealthChecks({
      describe: { wallet_stripe_checkout: { audience: "public" } },
      exclude: ["wallet_stripe_reconcile"],
      group: "Payments",
    });
    expect(checks.map((check) => check.name)).not.toContain(
      "wallet_stripe_reconcile",
    );
    expect(checks[0]?.describe).toMatchObject({
      audience: "public",
      group: "Payments",
    });
  });
});
