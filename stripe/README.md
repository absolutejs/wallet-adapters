# @absolutejs/wallet-stripe

Stripe Checkout funding and webhook normalization for `@absolutejs/wallet`.

Wallet is a required host peer (`>=0.12.0 <0.14.0`) and is externalized from the
adapter build. The host therefore owns one Wallet and transitive Agency runtime;
this adapter tests against exactly Wallet `0.13.0`.

The package publishes an AbsoluteJS Manifest contract 2 implementation of
`wallet/funding-adapter`, including its Stripe SDK and secret requirements, so
hosts can discover and wire it without maintaining a provider-specific
registry.

`toWalletFundingEvent()` bridges a verified normalized action into Wallet
0.7's atomic provider-event contract. The wallet store owns idempotency,
double-entry application, liability balances, dispute freezing, and reviewed
reactivation; the Stripe adapter never mutates host state itself.
`verifyAndNormalizeWebhook()` keeps the provider event type inside the adapter,
and Checkout returns only the stable hosted-session ID and URL rather than a
Stripe SDK object.

The adapter creates closed-loop funding Checkout sessions, verifies Stripe signatures,
and converts paid sessions, final refunds, disputes, and won disputes into stable,
idempotent wallet actions. Normalization leaves the ledger untouched. The host applies
the action through its wallet store in the same transaction and validates that the
provider identity belongs to the local owner.

Live marketplace funding should remain disabled until the payment provider has approved
the application model. A successful client redirect is never proof of payment; only a
verified webhook action may credit a wallet.

## Health checks

`@absolutejs/wallet-stripe/health` gives `@absolutejs/health` three described checks, alongside Wallet's own. All are for the team.

```ts
import { createHealthChecker } from "@absolutejs/health";
import { createWalletHealthChecks } from "@absolutejs/wallet/health";
import { createStripeWalletHealthChecks } from "@absolutejs/wallet-stripe/health";

const checker = createHealthChecker({
  checks: [...createWalletHealthChecks(), ...createStripeWalletHealthChecks()],
});
```

Nothing to wire: the adapter and the reconciler record what they do. A deposit outside the wallet's policy, or a request that isn't from Stripe, doesn't count. No message holds a session, event, customer, amount or key.

| Check | Fails or warns when |
| --- | --- |
| `wallet_stripe_checkout` | Deposit checkouts can't be opened. A refused API key fails at once; 3 in a row, or half of 5 or more, fails. |
| `wallet_stripe_webhooks` | Stripe events can't be verified, looked up or recorded. Signatures that stop matching name the stored signing secret; one forged request doesn't count. |
| `wallet_stripe_reconcile` | Fails at once, with no start-up grace, when Stripe settled a deposit the ledger never credited or credited differently, and while the webhook endpoint is disabled or moved. Warns on a deposit without a delivery receipt, an unreadable ledger, or Stripe lookups failing. |

Options: `windowMs` (15 min), `failAfter` (3), `graceMs` (2 min), `exclude`, `describe` and `group`. `@absolutejs/health` is an optional peer.

## Local diagnostics

Run `absolute-doctor --wallet-stripe` to inspect direct adapter calls. Use a stable `idempotencyKey` on `createFundingCheckout` when retrying the same request. Keep it distinct from the journal key produced by the verified webhook.

With Doctor 0.22, capture `await probeStripeWalletWebhook(options, adapter)` as JSON and run `absolute-doctor --wallet-stripe --evidence stripe.json` within one minute. The probe signs synthetic Checkout events locally using the supplied SDK and signing secret. Pass the deployed adapter to compare its verifier against an independently supplied signing secret. The default adapter uses the same options as the signer. A successful local check cannot confirm the secret registered at Stripe or delivery to your HTTP route.


## Delivery and settlement reconciliation

Use `createStripeWalletReconciler` for signed wallet Checkout events. Set up the optional receipt table with `stripeWalletReceiptSchemaSql()` during a reviewed migration. The example uses a Wallet SQL client and a private random receipt key of at least 32 characters. Use the same key in all replicas and keep it stable across webhook secret rotation. Otherwise the webhook secret serves as the receipt key.

```ts
import {
  createStripeWalletReconciler,
  createPostgresStripeWalletReceipts,
} from "@absolutejs/wallet-stripe";

const reconciler = createStripeWalletReconciler({
  stripe, webhookSecret, receiptSecret, endpointId, endpointUrl, livemode,
  receipts: createPostgresStripeWalletReceipts(client),
});
```

At the configured HTTPS POST route call `const delivery = await reconciler.receive(request)` on the unparsed request. A reverse proxy must preserve the configured public URL. The receiver verifies the signature before recording a receipt. A null result means no paid wallet Checkout action. Route unrelated events separately. For a delivery, validate the returned action and session ID against your trusted order before applying the usual idempotent funding event. A receipt confirms signed bytes reached the handler. It does not authorize funding, replace durable processing or assert which HTTP response Stripe observed.

For your own storage omit `receipts` and persist the returned proof alongside its event ID. Pass it as `receipt` when reconciling. With configured storage, the saved proof takes precedence.

```ts
const report = await reconciler.reconcile({
  store, eventId, order, payoutId,
});
await Bun.write("settlement.json", JSON.stringify(report));
```

Load `order` independently with the expected sessionId, ownerId, userSub, accountId, clearingAccountId and amountCents. Use the policy currency. Reconciliation reads Stripe and the journal without changing them. The optional payout ID requires a paid automatic payout containing the matching balance transaction. The search stops after 100 pages and fails closed if incomplete. Absent a payout ID, success means available Stripe balance only. Foreign exchange, partial capture, refunds and disputes require separate review. Run while Stripe still serves the event. Never recreate a charge based on a failed report.

Check the compact JSON within one minute using `absolute doctor --wallet-stripe --production --evidence settlement.json`. Omit production for test-mode fixtures. Keep the receipt and credentials private.
