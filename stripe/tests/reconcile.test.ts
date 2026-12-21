import { test, expect } from "bun:test";
import Stripe from "stripe";
import { createMemoryWalletStore, createWallet } from "@absolutejs/wallet";
import { createStripeWalletReconciler, toWalletFundingEvent } from "../src";
import {
  clearStripeWalletHealthLog,
  createStripeWalletHealthChecks,
} from "../src/health";

async function fixture() {
  const endpointUrl = "https://example.test/stripe";
  const endpointId = "we_123";
  const webhookSecret = "whsec_PRIVATE_MARKER";
  const order = {
    sessionId: "cs_test_123",
    ownerId: "PRIVATE_MARKER",
    userSub: "user",
    amountCents: 500,
    accountId: "buyer",
    clearingAccountId: "clearing",
  };
  const session = {
    object: "checkout.session",
    id: order.sessionId,
    status: "complete",
    mode: "payment",
    payment_intent: "pi_123",
    payment_status: "paid",
    livemode: false,
    amount_total: 500,
    currency: "usd",
    metadata: {
      kind: "wallet_funding",
      owner_id: order.ownerId,
      user_sub: order.userSub,
    },
  };
  const event = {
    id: "evt_123",
    type: "checkout.session.completed",
    object: "event",
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    data: { object: session },
  };
  const hook = {
    object: "webhook_endpoint",
    id: endpointId,
    url: endpointUrl,
    enabled_events: [event.type],
    status: "enabled",
    livemode: false,
  };
  const balance = {
    object: "balance_transaction",
    id: "txn_123",
    amount: 500,
    fee: 20,
    net: 480,
    currency: "usd",
    source: "ch_123",
    type: "charge",
    status: "available",
  };
  const charge = {
    object: "charge",
    id: "ch_123",
    status: "succeeded",
    payment_intent: "pi_123",
    paid: true,
    captured: true,
    amount_captured: 500,
    currency: "usd",
    amount_refunded: 0,
    refunded: false,
    disputed: false,
    livemode: false,
    balance_transaction: balance,
  };
  const intent = {
    object: "payment_intent",
    id: "pi_123",
    status: "succeeded",
    currency: "usd",
    amount_received: 500,
    livemode: false,
    latest_charge: charge,
  };
  const current = { ...session, payment_intent: intent };
  const payout = {
    id: "po_123",
    automatic: true,
    currency: "usd",
    status: "paid",
    livemode: false,
  };
  const calls: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const { pathname, searchParams } = new URL(req.url);
      calls.push(req.method + " " + pathname);
      if (req.method !== "GET") return new Response(null, { status: 405 });
      switch (pathname) {
        case "/v1/webhook_endpoints/we_123":
          return Response.json(hook);
        case "/v1/events/evt_123":
          return Response.json(event);
        case "/v1/checkout/sessions/cs_test_123":
          if (
            ![...searchParams.values()].includes(
              "payment_intent.latest_charge.balance_transaction",
            )
          )
            return new Response(null, { status: 400 });
          return Response.json(current);
        case "/v1/payouts/po_123":
          return Response.json(payout);
        case "/v1/balance_transactions":
          if (searchParams.get("payout") !== payout.id)
            return new Response(null, { status: 400 });
          return Response.json(
            searchParams.get("starting_after") === "txn_before"
              ? { data: [balance], has_more: false }
              : { data: [{ id: "txn_before" }], has_more: true },
          );
        default:
          return new Response("PRIVATE_MARKER", { status: 404 });
      }
    },
  });
  try {
    const stripe = new Stripe("sk_test_local", {
      host: "127.0.0.1",
      port: server.port,
      protocol: "http",
      maxNetworkRetries: 0,
    });
    const options = {
      stripe,
      endpointId,
      endpointUrl,
      livemode: false,
      webhookSecret,
    };
    const recon = createStripeWalletReconciler(options);
    const payload = JSON.stringify(event);
    const header = await stripe.webhooks.generateTestHeaderStringAsync({
      payload,
      secret: webhookSecret,
    });
    const request = (body = payload, url = endpointUrl) =>
      new Request(url, {
        method: "POST",
        headers: { "stripe-signature": header },
        body,
      });
    const delivery = await recon.receive(request());
    if (!delivery) throw Error("expected delivery");
    const store = createMemoryWalletStore();
    const wallet = createWallet(store);
    await wallet.createAccount(order.ownerId, order.accountId);
    await wallet.createAccount("platform", order.clearingAccountId);
    const input = {
      order,
      eventId: event.id,
      receipt: delivery.receipt,
      store,
    };
    const apply = () =>
      wallet.applyFundingEvent(
        toWalletFundingEvent(delivery.action, {
          accountId: order.accountId,
          clearingAccountId: order.clearingAccountId,
        })!,
      );
    return {
      server,
      order,
      apply,
      options,
      request,
      payload,
      hook,
      event,
      session,
      charge,
      balance,
      current,
      intent,
      input,
      recon,
      calls,
      payout,
    };
  } catch (e) {
    server.stop(true);
    throw e;
  }
}

test("local SDK checks receipt, Stripe settlement, journal and paginated payout with GET requests only", async () => {
  const f = await fixture();
  try {
    const { recon, input, request, payload, apply, calls } = f;
    await expect(recon.receive(request(payload + " "))).rejects.toThrow();
    await expect(
      recon.receive(request(payload, "https://example.test/elsewhere")),
    ).rejects.toThrow();
    expect((await recon.receive(request()))?.receipt).toBe(input.receipt);
    expect((await recon.reconcile(input)).outcome).toBe("missing");
    await apply();
    const report = await recon.reconcile(input);
    expect(report.outcome).toBe("available");
    expect(JSON.stringify(report)).not.toContain("PRIVATE_MARKER");
    expect(
      (await recon.reconcile({ ...input, payoutId: f.payout.id })).outcome,
    ).toBe("paid");
    expect(
      calls.filter((c) => c.endsWith("/balance_transactions")),
    ).toHaveLength(2);
    expect(calls.every((c) => c.startsWith("GET "))).toBe(true);
    expect((await input.store.history("buyer")).length).toBe(1);
  } finally {
    f.server.stop(true);
  }
});

test("refuses mismatched identities, unsettled funds, invalid receipts, reversals and store failures", async () => {
  const f = await fixture();
  try {
    const { recon, input, apply } = f;
    await apply();
    for (const [object, key, value, expected] of [
      [input, "receipt", undefined, "delivery"],
      [input, "receipt", "0".repeat(64), "delivery"],
      [f.hook, "enabled_events", [], "endpoint"],
      [f.hook, "status", "disabled", "endpoint"],
      [f.hook, "livemode", true, "endpoint"],
      [f.event, "id", "evt_other", "event"],
      [f.event, "created", 1, "delivery"],
      [f.order, "ownerId", "other", "order"],
      [f.order, "amountCents", 600, "order"],
      [f.current, "currency", "eur", "payment"],
      [f.intent, "id", "pi_other", "payment"],
      [f.charge, "captured", false, "payment"],
      [f.charge, "disputed", true, "dispute"],
      [f.charge, "amount_refunded", 1, "refund"],
      [f.balance, "source", "ch_other", "balance"],
      [f.balance, "net", 0, "balance"],
      [f.balance, "status", "pending", "pending"],
      [f.payout, "status", "failed", "payout"],
      [f.payout, "automatic", false, "payout"],
    ] as const) {
      const row = object as Record<string, unknown>,
        old = row[key];
      row[key] = value;
      expect(
        (await recon.reconcile({ ...input, payoutId: "po_123" })).outcome,
      ).toBe(expected);
      row[key] = old;
    }
    const persisted = createStripeWalletReconciler({
      ...f.options,
      receipts: {
        record: async () => {
          throw Error("PRIVATE_MARKER");
        },
        read: async () => null,
      },
    });
    await expect(persisted.receive(f.request())).rejects.toThrow();
    expect((await persisted.reconcile(input)).outcome).toBe("delivery");
    expect(
      (await recon.reconcile({ ...input, eventId: "evt_unknown" })).outcome,
    ).toBe("unavailable");
  } finally {
    f.server.stop(true);
  }
});

test("health: a deposit Stripe settled that the ledger never credited fails at once", async () => {
  clearStripeWalletHealthLog();
  const f = await fixture();
  try {
    const { recon, input, apply } = f;
    const check = () =>
      createStripeWalletHealthChecks()
        .find((entry) => entry.name === "wallet_stripe_reconcile")!
        .check();
    expect((await check()).status).toBe("pass");
    expect((await recon.reconcile(input)).outcome).toBe("missing");
    // No start-up grace: the books need a person.
    const failed = await check();
    expect(failed.status).toBe("fail");
    expect(failed.message).toBe(
      "Stripe settled 1 deposit the ledger never credited",
    );
    expect(JSON.stringify(failed)).not.toContain("PRIVATE_MARKER");
    await apply();
    expect((await recon.reconcile(input)).outcome).toBe("available");
    // It stays for the window; a person looks at it.
    expect((await check()).status).toBe("fail");
  } finally {
    f.server.stop(true);
    clearStripeWalletHealthLog();
  }
});

test("health: webhooks signed with another secret fail three in a row; one forged request doesn't count", async () => {
  clearStripeWalletHealthLog();
  const f = await fixture();
  try {
    const { recon, payload, options } = f;
    const check = () =>
      createStripeWalletHealthChecks({ graceMs: 0 })
        .find((entry) => entry.name === "wallet_stripe_webhooks")!
        .check();
    const forged = async () => {
      const header = await options.stripe.webhooks.generateTestHeaderStringAsync(
        { payload, secret: "whsec_rotated_elsewhere" },
      );
      await expect(
        recon.receive(
          new Request(options.endpointUrl, {
            body: payload,
            headers: { "stripe-signature": header },
            method: "POST",
          }),
        ),
      ).rejects.toThrow("Stripe wallet signature verification failed");
    };
    expect(await recon.receive(f.request())).not.toBeNull();
    await forged();
    expect((await check()).status).toBe("pass");
    await forged();
    await forged();
    const failed = await check();
    expect(failed.status).toBe("fail");
    expect(failed.message).toBe(
      "Handling a Stripe wallet event failed 3 times in a row: signatures don't match (is the stored webhook signing secret current?)",
    );
    expect(JSON.stringify(failed)).not.toContain("PRIVATE_MARKER");
    // Fixed: no longer in a row, but 3 of 5 deliveries failed in the window.
    expect(await recon.receive(f.request())).not.toBeNull();
    expect((await check()).message).toBe(
      "Handling a Stripe wallet event failed 3 times in the last 15 min: signatures don't match (is the stored webhook signing secret current?)",
    );
    // Good deliveries bring the share under half.
    expect(await recon.receive(f.request())).not.toBeNull();
    expect(await recon.receive(f.request())).not.toBeNull();
    expect((await check()).status).toBe("pass");
  } finally {
    f.server.stop(true);
    clearStripeWalletHealthLog();
  }
});

test("health: a disabled webhook endpoint fails until reconciliation gets past it", async () => {
  clearStripeWalletHealthLog();
  const f = await fixture();
  try {
    const { recon, input, apply, hook } = f;
    await apply();
    const check = () =>
      createStripeWalletHealthChecks({ graceMs: 0 })
        .find((entry) => entry.name === "wallet_stripe_reconcile")!
        .check();
    hook.status = "disabled";
    expect((await recon.reconcile(input)).outcome).toBe("endpoint");
    expect((await check()).message).toBe(
      "The Stripe webhook endpoint is disabled, moved or doesn't send Checkout events, so deposits aren't delivered",
    );
    hook.status = "enabled";
    expect((await recon.reconcile(input)).outcome).toBe("available");
    expect((await check()).status).toBe("pass");
  } finally {
    f.server.stop(true);
    clearStripeWalletHealthLog();
  }
});
