import { createHmac, timingSafeEqual } from "node:crypto";
import {
  inspectWalletFunding,
  steamLikeWalletPolicy,
  type WalletStore,
} from "@absolutejs/wallet";
import type Stripe from "stripe";
import {
  recordStripeWalletFailure,
  recordStripeWalletProblem,
  recordStripeWalletSuccess,
  watchStripeWallet,
} from "./healthLog";
import {
  createStripeWalletAdapter,
  toWalletFundingEvent,
  type AdapterOptions,
  type StripeWalletAction,
} from "./index";

export type StripeWalletReceipts = {
  record: (
    endpointId: string,
    eventId: string,
    receipt: string,
  ) => Promise<void>;
  read: (endpointId: string, eventId: string) => Promise<string | null>;
};
export const stripeWalletReceiptSchemaSql =
  () => `CREATE TABLE IF NOT EXISTS stripe_wallet_receipts (
 endpoint_id text NOT NULL, event_id text NOT NULL, proof text NOT NULL,
 received_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(endpoint_id,event_id)
)`;
export function createPostgresStripeWalletReceipts(
  client: Pick<import("@absolutejs/wallet").WalletSqlClient, "query">,
): StripeWalletReceipts {
  return {
    async record(endpointId, eventId, receipt) {
      const saved = await client.query(
        `INSERT INTO stripe_wallet_receipts(endpoint_id,event_id,proof) VALUES ($1,$2,$3)
 ON CONFLICT(endpoint_id,event_id) DO UPDATE SET proof=EXCLUDED.proof
 WHERE stripe_wallet_receipts.proof=EXCLUDED.proof RETURNING event_id`,
        [endpointId, eventId, receipt],
      );
      if (saved.rows.length !== 1)
        throw new Error("Conflicting Stripe delivery receipt");
    },
    async read(endpointId, eventId) {
      const { rows } = await client.query<{ proof: string }>(
        "SELECT proof FROM stripe_wallet_receipts WHERE endpoint_id=$1 AND event_id=$2",
        [endpointId, eventId],
      );
      return rows[0]?.proof ?? null;
    },
  };
}

export type StripeWalletReconciliationOptions = AdapterOptions & {
  stripe: Pick<
    Stripe,
    | "checkout"
    | "paymentIntents"
    | "webhooks"
    | "webhookEndpoints"
    | "events"
    | "payouts"
    | "balanceTransactions"
  >;
  receipts?: StripeWalletReceipts;
  /** Keep this key stable across Stripe endpoint signing secret rotations. */
  receiptSecret?: string;
  endpointId: string;
  endpointUrl: string;
  livemode: boolean;
};

export type StripeWalletOrder = {
  sessionId: string;
  ownerId: string;
  userSub: string;
  amountCents: number;
  accountId: string;
  clearingAccountId: string;
};

type Outcome =
  | "invalid"
  | "endpoint"
  | "event"
  | "delivery"
  | "order"
  | "payment"
  | "refund"
  | "dispute"
  | "pending"
  | "balance"
  | "missing"
  | "conflict"
  | "journal"
  | "payout"
  | "unavailable"
  | "available"
  | "paid";
type Funding = Extract<StripeWalletAction, { kind: "fund" }>;
/* Outcomes that say something about the wallet rather than one order. A
 * lookup that threw is recorded with its cause where it is caught. */
const PROBLEMS: ReadonlySet<Outcome> = new Set<Outcome>([
  "conflict",
  "delivery",
  "endpoint",
  "journal",
  "missing",
]);
const recordReconciliation = (outcome: Outcome) => {
  if (outcome === "unavailable" || outcome === "invalid") return;
  if (PROBLEMS.has(outcome))
    recordStripeWalletProblem("reconcile", outcome, "invalid");
  else recordStripeWalletSuccess("reconcile", outcome);
};
const present = (s: unknown): s is string =>
  typeof s === "string" && s.trim().length > 0;
const idOf = (v: string | { id: string } | null | undefined) =>
  typeof v === "string" ? v : v?.id;
const isCheckout = (e: Stripe.Event) =>
  e.type === "checkout.session.completed" ||
  e.type === "checkout.session.async_payment_succeeded";

/** Receipt creation belongs in the HTTP handler. Reconciliation only performs reads. */
export function createStripeWalletReconciler(
  options: StripeWalletReconciliationOptions,
) {
  const { stripe, webhookSecret, endpointId, endpointUrl, livemode, receipts } =
    options;
  const currency = (
    options.policy ?? steamLikeWalletPolicy
  ).currency.toLowerCase();
  const endpoint = new URL(endpointUrl);
  const receiptSecret = options.receiptSecret ?? webhookSecret;
  if (
    options.receiptSecret !== undefined &&
    (!present(receiptSecret) || receiptSecret.length < 32)
  )
    throw new Error(
      "Use a private random receipt secret of at least 32 characters",
    );
  if (
    endpoint.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.hash ||
    !/^we_[a-zA-Z0-9_]+$/.test(endpointId) ||
    typeof livemode !== "boolean" ||
    !present(webhookSecret) ||
    /\s/.test(webhookSecret) ||
    !/^[a-z]{3}$/.test(currency)
  )
    throw new Error("Invalid Stripe wallet endpoint configuration");
  const adapter = createStripeWalletAdapter(options);
  // Only the receipt MAC needs to be saved. It is scoped to this endpoint and
  // the signed Checkout facts. Independent of delivery time and retry headers.
  function proof(
    event: Stripe.Event,
    session: Stripe.Checkout.Session,
    action: Funding,
  ) {
    return createHmac("sha256", receiptSecret)
      .update(
        JSON.stringify([
          "absolutejs.wallet.delivery.v1",
          endpointId,
          endpoint.href,
          livemode,
          event.id,
          event.type,
          event.created,
          session.id,
          action.paymentRef,
          action.ownerId,
          action.userSub,
          action.amountCents,
          currency,
        ]),
      )
      .digest();
  }
  async function funding(event: Stripe.Event) {
    if (
      !isCheckout(event) ||
      event.livemode !== livemode ||
      !present(event.id) ||
      !Number.isSafeInteger(event.created)
    )
      return;
    const session = event.data.object as Stripe.Checkout.Session;
    if (
      session.object !== "checkout.session" ||
      session.mode !== "payment" ||
      session.livemode !== livemode ||
      session.currency !== currency ||
      !present(session.id) ||
      !present(idOf(session.payment_intent))
    )
      return;
    const action = await adapter.normalizeEvent(event);
    if (action.kind !== "fund" || action.amountCents <= 0) return;
    return { action, session };
  }
  async function receive(request: Request) {
    if (request.method !== "POST" || request.url !== endpoint.href)
      throw new Error("Unexpected Stripe wallet route");
    const signature = request.headers.get("stripe-signature");
    if (!signature) throw new Error("Stripe signature required");
    const payload = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(await request.arrayBuffer());
    const event = await adapter.verifyWebhook(payload, signature).catch(() => {
      // Stripe SDK errors can carry raw request bodies and signature headers.
      throw new Error("Stripe wallet signature verification failed");
    });
    if (event.livemode !== livemode) {
      recordStripeWalletProblem("webhooks", "mode", "invalid");
      throw new Error("Unexpected Stripe event mode");
    }
    const item = await funding(event);
    if (!item) return null;
    const receipt = proof(event, item.session, item.action).toString("hex");
    if (receipts)
      await watchStripeWallet("webhooks", "receipt", () =>
        receipts.record(endpointId, event.id, receipt),
      );
    return { action: item.action, sessionId: item.session.id, receipt };
  }
  async function reconcile(input: {
    eventId: string;
    receipt?: string | null;
    order: StripeWalletOrder;
    store: Pick<WalletStore, "transactionByIdempotencyKey" | "account">;
    payoutId?: string;
  }) {
    const observedAt = Date.now();
    const { eventId, payoutId, store } = input;
    const order = { ...input.order };
    const report = (outcome: Outcome) => {
      // Recorded for `@absolutejs/wallet-stripe/health`.
      recordReconciliation(outcome);
      return {
        package: "@absolutejs/wallet-stripe",
        kind: "stripe-wallet-reconciliation",
        contract: 1,
        observedAt,
        livemode,
        payoutRequested: payoutId !== undefined,
        outcome,
      } as const;
    };
    if (
      !/^evt_[a-zA-Z0-9_]+$/.test(eventId) ||
      !/^cs_[a-zA-Z0-9_]+$/.test(order.sessionId) ||
      ![
        order.ownerId,
        order.userSub,
        order.accountId,
        order.clearingAccountId,
      ].every(present) ||
      order.accountId === order.clearingAccountId ||
      !Number.isSafeInteger(order.amountCents) ||
      order.amountCents <= 0 ||
      (payoutId !== undefined && !/^po_[a-zA-Z0-9_]+$/.test(payoutId))
    )
      return report("invalid");
    try {
      const receipt = receipts
        ? await receipts.read(endpointId, eventId)
        : input.receipt;
      if (typeof receipt !== "string" || !/^[a-f0-9]{64}$/.test(receipt))
        return report("delivery");
      const hook = await stripe.webhookEndpoints.retrieve(endpointId);
      if (
        hook.id !== endpointId ||
        hook.livemode !== livemode ||
        hook.status !== "enabled" ||
        hook.url !== endpoint.href
      )
        return report("endpoint");
      const event = await stripe.events.retrieve(eventId);
      if (
        event.id !== eventId ||
        !isCheckout(event) ||
        event.livemode !== livemode
      )
        return report("event");
      if (
        !hook.enabled_events.includes("*") &&
        !hook.enabled_events.includes(event.type)
      )
        return report("endpoint");
      const item = await funding(event);
      if (!item) return report("event");
      const { session, action } = item;
      if (
        !timingSafeEqual(
          Buffer.from(receipt, "hex"),
          proof(event, session, action),
        )
      )
        return report("delivery");
      if (
        session.id !== order.sessionId ||
        action.ownerId !== order.ownerId ||
        action.userSub !== order.userSub ||
        action.amountCents !== order.amountCents
      )
        return report("order");
      const current = await stripe.checkout.sessions.retrieve(order.sessionId, {
        expand: ["payment_intent.latest_charge.balance_transaction"],
      });
      if (
        current.id !== session.id ||
        current.mode !== "payment" ||
        current.status !== "complete" ||
        current.payment_status !== "paid" ||
        current.livemode !== livemode ||
        current.currency !== currency ||
        current.amount_total !== order.amountCents
      )
        return report("payment");
      const intent = current.payment_intent;
      if (
        !intent ||
        typeof intent === "string" ||
        intent.id !== action.paymentRef ||
        intent.livemode !== livemode ||
        intent.status !== "succeeded" ||
        intent.currency !== currency ||
        intent.amount_received !== order.amountCents
      )
        return report("payment");
      const charge = intent.latest_charge;
      if (
        !charge ||
        typeof charge === "string" ||
        !present(charge.id) ||
        idOf(charge.payment_intent) !== intent.id ||
        charge.livemode !== livemode ||
        charge.status !== "succeeded" ||
        charge.paid !== true ||
        charge.captured !== true ||
        charge.currency !== currency ||
        charge.amount_captured !== order.amountCents
      )
        return report("payment");
      if (charge.refunded !== false || charge.amount_refunded !== 0)
        return report("refund");
      if (charge.disputed !== false) return report("dispute");
      const balance = charge.balance_transaction;
      if (!balance) return report("pending");
      if (
        typeof balance === "string" ||
        !present(balance.id) ||
        idOf(balance.source) !== charge.id ||
        balance.type !== "charge" ||
        balance.currency !== currency ||
        balance.amount !== order.amountCents ||
        !Number.isSafeInteger(balance.fee) ||
        balance.fee < 0 ||
        balance.net !== balance.amount - balance.fee
      )
        return report("balance");
      if (balance.status !== "available") return report("pending");
      const account = await store.account(order.accountId);
      const clearing = await store.account(order.clearingAccountId);
      if (
        account?.id !== order.accountId ||
        account.ownerId !== order.ownerId ||
        clearing?.id !== order.clearingAccountId ||
        account.currency.toLowerCase() !== currency ||
        clearing.currency.toLowerCase() !== currency
      )
        return report("order");
      const expected = toWalletFundingEvent(action, {
        accountId: order.accountId,
        clearingAccountId: order.clearingAccountId,
      });
      if (!expected) return report("order");
      const journal = await inspectWalletFunding(store, expected);
      if (journal.outcome === "missing" || journal.outcome === "conflict")
        return report(journal.outcome);
      if (journal.outcome !== "matched") return report("journal");
      if (payoutId === undefined) return report("available");
      const payout = await stripe.payouts.retrieve(payoutId);
      if (
        payout.id !== payoutId ||
        payout.status !== "paid" ||
        payout.livemode !== livemode ||
        payout.automatic !== true ||
        payout.currency !== currency ||
        payout.reversed_by
      )
        return report("payout");
      let cursor: string | undefined;
      for (let page = 0; page < 100; page++) {
        const list = await stripe.balanceTransactions.list({
          payout: payoutId,
          limit: 100,
          ...(cursor ? { starting_after: cursor } : {}),
        });
        if (
          list.data.some(
            (row) =>
              row.id === balance.id &&
              idOf(row.source) === charge.id &&
              row.currency === currency &&
              row.amount === balance.amount &&
              row.net === balance.net,
          )
        )
          return report("paid");
        if (!list.has_more) return report("payout");
        const last = list.data.at(-1)?.id;
        if (!last || cursor === last) break;
        cursor = last;
      }
      return report("unavailable");
    } catch (error) {
      recordStripeWalletFailure("reconcile", "lookup", error);
      return report("unavailable");
    }
  }
  return { receive, reconcile };
}
