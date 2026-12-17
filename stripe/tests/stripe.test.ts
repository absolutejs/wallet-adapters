import { describe, expect, test } from "bun:test";
import { probeStripeWalletWebhook, createStripeWalletAdapter, toWalletFundingEvent } from "../src/index";
import { manifest } from "../src/manifest";
import Stripe from "stripe";

const retrieved: Stripe.PaymentIntent = {
  id: "pi_wallet",
  object: "payment_intent",
  metadata: {
    kind: "wallet_funding",
    user_sub: "user:1",
    owner_id: "player:1",
  },
} as unknown as Stripe.PaymentIntent;
let checkoutInput: unknown;
const adapter = createStripeWalletAdapter({
  webhookSecret: "whsec_test",
  stripe: {
    checkout: {
      sessions: {
        create: async (input: unknown) => {
          checkoutInput = input;
          return { id: "cs_test", url: "https://checkout.test" };
        },
      },
    } as never,
    paymentIntents: { retrieve: async () => retrieved } as never,
    webhooks: {
      constructEventAsync: async () => ({ id: "evt_verified" }),
    } as never,
  },
});
const event = <T extends Stripe.Event.Type>(
  type: T,
  object: unknown,
): Stripe.Event =>
  ({
    id: `evt_${type}`,
    type,
    data: { object },
    livemode: false,
  }) as Stripe.Event;

describe("Stripe wallet adapter", () => {
  test("publishes a contract 2 funding implementation", () => {
    expect(manifest.contract).toBe(2);
    expect(manifest.implements).toEqual([
      expect.objectContaining({
        contract: "wallet/funding-adapter",
        factory: "createStripeWalletAdapter",
        from: "@absolutejs/wallet-stripe",
      }),
    ]);
    expect(manifest.implements?.[0]?.requires?.peers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "@absolutejs/wallet",
          range: ">=0.11.0 <0.12.0",
        }),
      ]),
    );
  });
  test("normalizes paid checkout without trusting client callbacks", async () => {
    const action = await adapter.normalizeEvent(
      event("checkout.session.completed", {
        id: "cs_1",
        metadata: {
          kind: "wallet_funding",
          user_sub: "user:1",
          owner_id: "player:1",
        },
        payment_status: "paid",
        amount_total: 500,
        payment_intent: "pi_wallet",
      }),
    );
    expect(action).toMatchObject({
      kind: "fund",
      ownerId: "player:1",
      amountCents: 500,
      idempotencyKey: "stripe:wallet:cs_1",
    });
  });
  test("verifies and normalizes in one provider-contained boundary", async () => {
    const verified = await adapter.verifyAndNormalizeWebhook("{}", "signature");
    expect(verified).toMatchObject({
      eventId: "evt_verified",
      kind: "ignored",
    });
  });
  test("allows Stripe Checkout to create a customer for a first deposit", async () => {
    await adapter.createFundingCheckout({
      amountCents: 500,
      cancelUrl: "https://app.test/wallet",
      ownerId: "project-1",
      successUrl: "https://app.test/wallet?funding=success",
      userSub: "user-1",
    });
    expect((checkoutInput as { customer?: string }).customer).toBeUndefined();
  });
  test("normalizes final refunds once", async () => {
    const action = await adapter.normalizeEvent(
      event("refund.updated", {
        id: "re_1",
        status: "succeeded",
        amount: 125,
        payment_intent: "pi_wallet",
      }),
    );
    expect(action).toMatchObject({
      kind: "refund",
      amountCents: -125,
      idempotencyKey: "stripe:refund:re_1",
      freeze: false,
    });
  });
  test("bridges normalized evidence into the atomic wallet event contract", async () => {
    const action = await adapter.normalizeEvent(
      event("charge.dispute.created", {
        id: "dp_bridge",
        amount: 500,
        payment_intent: "pi_wallet",
      }),
    );
    expect(
      toWalletFundingEvent(action, {
        accountId: "wallet:project-1",
        clearingAccountId: "wallet:stripe:clearing",
      }),
    ).toEqual({
      accountId: "wallet:project-1",
      amountCents: 500,
      clearingAccountId: "wallet:stripe:clearing",
      idempotencyKey: "stripe:dispute:dp_bridge:opened",
      kind: "dispute",
      paymentRef: "dp_bridge",
    });
  });
  test("freezes on dispute and restores a won dispute", async () => {
    const opened = await adapter.normalizeEvent(
      event("charge.dispute.created", {
        id: "dp_1",
        amount: 500,
        payment_intent: "pi_wallet",
      }),
    );
    const won = await adapter.normalizeEvent(
      event("charge.dispute.closed", {
        id: "dp_1",
        status: "won",
        amount: 500,
        payment_intent: "pi_wallet",
      }),
    );
    expect(opened).toMatchObject({
      kind: "dispute",
      amountCents: -500,
      freeze: true,
    });
    expect(won).toMatchObject({
      kind: "dispute-reversal",
      amountCents: 500,
      freeze: true,
    });
  });
  test("ignores unrelated Stripe activity", async () =>
    expect(
      (await adapter.normalizeEvent(event("customer.subscription.updated", {})))
        .kind,
    ).toBe("ignored"));
});


test("the real Stripe SDK checks signed, altered, unpaid and repeated local events", async () => {
  const stripe = new Stripe("sk_test_synthetic");
  const options = { stripe, webhookSecret: "whsec_PRIVATE_MARKER" };
  const report = await probeStripeWalletWebhook(options);
  expect(report.outcome).toBe("verified");
  expect(JSON.stringify(report)).not.toContain("PRIVATE_MARKER");
  const wrong = createStripeWalletAdapter({...options, webhookSecret:"whsec_other"});
  expect((await probeStripeWalletWebhook(options, wrong)).outcome).toBe("verification");
  const unchecked=createStripeWalletAdapter(options);
  const bypass = {verifyAndNormalizeWebhook: async (payload: string)=>unchecked.normalizeEvent(JSON.parse(payload))};
  expect((await probeStripeWalletWebhook(options,bypass)).outcome).toBe("tamper");
  expect((await probeStripeWalletWebhook({...options,webhookSecret:" "})).outcome).toBe("configuration");
});

test("checkout retries forward a caller-owned idempotency key",async()=>{
 let sent:unknown;
 const local=createStripeWalletAdapter({webhookSecret:"whsec_test",stripe:{
  checkout:{sessions:{create:async(_:unknown,opts:unknown)=>{sent=opts;return {id:"local",url:null}}}}
 } as never});
 const input={amountCents:500,ownerId:"owner",userSub:"user",successUrl:"https://app.test",cancelUrl:"https://app.test",idempotencyKey:"one"};
 await local.createFundingCheckout(input);
 expect(sent).toEqual({idempotencyKey:"one"});
 await expect(local.createFundingCheckout({...input,idempotencyKey:" "})).rejects.toThrow(/blank/);
});
