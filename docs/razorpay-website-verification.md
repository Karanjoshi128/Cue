# Razorpay website verification for Cue

## Public URLs

Use the live HTTPS pages after the changes are deployed.

| Dashboard field | Cue URL |
| --- | --- |
| Website | https://trycue.space/ |
| About us | https://trycue.space/about |
| Contact us | https://trycue.space/contact |
| Pricing details | https://trycue.space/#pricing |
| Terms and conditions | https://trycue.space/terms |
| Privacy policy | https://trycue.space/privacy |
| Refunds and cancellations | https://trycue.space/refund-policy |
| Shipping or service delivery, if requested | https://trycue.space/shipping-policy |

## Business details and sample invoice

- Use the business type, legal name, and address from the merchant's registration. The Cue website currently identifies Karan Joshi as the operator. Confirm this matches the Razorpay application.
- Set `CUE_PUBLIC_BUSINESS_ADDRESS`, `CUE_PUBLIC_SUPPORT_PHONE`, and `CUE_PUBLIC_SUPPORT_HOURS` in the VM's shared environment before the website build. These fields are displayed publicly on Contact. Use approved business details and include the time zone in support hours.
- Upload the sample invoice in the Dashboard. The sample uses a fictional customer and the Pro monthly price. If the application requires GST or specific supplier details on the sample, use the verified business details and applicable tax treatment.
- Confirm who handles billing complaints and verify that the published support channels work before submitting. Provide any extra grievance contact details requested for the merchant's business type.

## Dashboard submission

1. Complete the dashboard's KYC and settlement account checks for the chosen business type.
2. Open **Account & Settings → Website and app settings → Business website detail**. Add or update the Cue website, enter the policy URLs, and upload the sample invoice.
3. If the dashboard asks for reviewer access, explain that Cue uses email one-time codes and arrange access to a dedicated demo workspace through Razorpay's review channel.
4. Submit the website for review from the merchant account and track messages in the Dashboard. Confirm live-key access separately after the website is approved.

## Subscriptions (auto-renew)

Pro and Agency are sold as Razorpay Subscriptions that renew every month or year until the customer cancels. The checkout popup on the pricing section creates the subscription, opens Razorpay's checkout, and moves the workspace to the paid plan once Razorpay confirms it. The webhook keeps the plan in step with renewals, failed charges and cancellations.

| Piece | Where |
| --- | --- |
| API client, signatures, price check | `src/lib/razorpay.ts` |
| Plan follows the subscription | `src/lib/billing.ts` |
| Checkout, confirm, cancel auto-renew | `src/lib/billing-actions.ts` |
| Pay first, sign in after (not signed in) | `src/lib/guest-checkout.ts` |
| Checkout popup | `src/components/landing/pricing-checkout.tsx` |
| Webhook | `src/app/api/webhooks/razorpay/route.ts` |
| Settings → Plan and usage | `src/components/billing-panel.tsx` |
| Tables | `prisma/manual/2026-12-11-razorpay-subscriptions.sql`, `prisma/manual/2026-12-11-guest-checkout.sql` |
| Plans | `scripts/razorpay-plans.mts` (standard prices) |
| Prices set in the admin panel | `src/lib/plan-prices.ts`, `checkoutPlanId` in `src/lib/razorpay.ts`, `/admin/pricing` |
| Checks | `scripts/e2e-billing.ts` |

Rules the code follows:

- A subscription in `authenticated`, `active` or `pending` sets the workspace to the plan it was bought for. When that subscription is `halted`, `cancelled`, `completed`, `expired` or `paused`, the workspace drops to Free.
- Workspaces with no subscription (the grandfathered Pro workspaces, staff-assigned plans) are never changed. The internal Unlimited plan is never changed.
- Every webhook re-reads the subscription from Razorpay's API, so duplicates and out-of-order events are harmless.
- Checkout refuses a workspace that already pays. Changing plans is by email for now.
- Cancelling from Settings stops renewal at the end of the paid period.
- Deleting a workspace for good cancels its subscription first. If Razorpay refuses, the deletion waits for the next hourly run.
- Checkout is hidden (the popup falls back to the email request) until the keys, the webhook secret and all four plan ids are set.

How the popup gets people to Razorpay with the fewest steps:

- **Signed in, admin of one workspace:** "Get Pro" opens Razorpay straight away. The period comes from the pricing table's Monthly/Annual switch.
- **Signed in, admin of several:** the popup asks which workspace, then Pay.
- **Signed in, admin of none:** they name a workspace in the popup; it's made, then Razorpay opens.
- **Not signed in (pay first):** they give an email and a workspace name, then pay. Nothing is created until Razorpay confirms the payment (browser callback or webhook, whichever comes first, once). Then Cue makes the workspace on the paid plan, makes that email its admin and sends a welcome email. They sign in later with the usual code, which is where the inbox is proved theirs. An email that already has an account gets the new workspace added to it (shown in the workspace menu); checkout never says whether an email is registered.
- Pay first checks the address can receive mail (DNS), refuses throwaway inboxes, suggests fixes for common typos (gmial.com), and limits starts to 6 per IP and 4 per email an hour. Set `TURNSTILE_SECRET_KEY` to also require the Turnstile check.

### Changing prices (admin panel → Pricing)

Type a new monthly price for Pro or Agency; the annual price follows (20% off, `annualPerMonth` in `src/lib/pricing.ts`). On save, Cue makes the Razorpay plans for the new price first (Razorpay plans can't change their amount), remembers them in `RazorpayPlanRef`, then shows the price on the site at once. The standard price keeps the plans in the env. Customers already subscribed keep the price they signed up at. "Back to standard prices" removes the override. Table SQL: `prisma/manual/2026-12-12-plan-prices.sql`.

### Server environment

All in `/srv/cue/shared/.env` on the VM. Live keys are IP-whitelisted to the VM.

```
RAZORPAY_KEY_ID=
RAZORPAY_KEY_SECRET=
RAZORPAY_WEBHOOK_SECRET=
RAZORPAY_PLAN_PRO_MONTHLY=
RAZORPAY_PLAN_PRO_ANNUAL=
RAZORPAY_PLAN_AGENCY_MONTHLY=
RAZORPAY_PLAN_AGENCY_ANNUAL=
# Optional: Turnstile check on pay-first checkout (Cloudflare secret key).
TURNSTILE_SECRET_KEY=
```

### Go-live order

1. Confirm **Subscriptions** is enabled on the Cue merchant account.
2. Run the table SQL on the VM: `sudo -u postgres psql -d cue -c 'set role cue_app' -f 2026-12-11-razorpay-subscriptions.sql`. It only adds a table.
3. Create the plans on the VM and copy the printed lines into the env: `node --env-file=/srv/cue/shared/.env scripts/razorpay-plans.mts`. Running it again reuses the same plans.
4. In the dashboard, open **Webhooks**, add `https://trycue.space/api/webhooks/razorpay`, pick every `subscription.*` event, and set a secret. Put the same secret in `RAZORPAY_WEBHOOK_SECRET`.
5. Merge and deploy. The deploy reads the env at start.
6. Buy Pro monthly for a staff workspace, check Settings shows the renewal date, then cancel auto-renew and refund the payment from the dashboard.

Standard prices come from `src/lib/pricing.ts`; live prices from the admin panel (see above). Checkout refuses a plan whose amount or cycle doesn't match the live price. To change a *standard* price in code, run step 3 again and update the env.

[Razorpay website submission guide](https://razorpay.com/docs/payments/dashboard/account-settings/business-website-details) · [Razorpay Test and Live API keys](https://razorpay.com/docs/payments/dashboard/account-settings/api-keys)
