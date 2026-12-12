# Free trial plan (decided, not built)

**Decided:** 13 December 2026 by Karan.
**Status:** parked. Build only after the Meta app review answer (expected around 22 December 2026).

## The decision

Replace the Free-forever plan with a **14-day free trial of Pro**, followed by a **hard stop**.

- **During the trial:** the workspace gets full Pro limits. No card is needed to start.
- **When the trial ends:** the workspace becomes read-only until someone pays.
  - Scheduled posts stop publishing.
  - Nothing is deleted.
- **One trial per person:** a second workspace created by the same person doesn't get a new trial.
- **Urgency emails:** sent on day 3, day 10 and day 13, for example "3 days left; your scheduled posts will stop".

## Why

1. **Free forever is enough to run a small agency.** Free gives 2 clients per workspace, and one login can create up to 10 workspaces (`MAX_ADMIN_WORKSPACES` in `src/lib/workspace-create.ts`). Each new workspace starts on Free (`SIGNUP_PLAN` in `src/lib/plans.ts`).
2. **Agencies are business buyers who expect to pay.**
3. **Free users have real costs.** They use storage and the shared YouTube API quota.
4. **14 days, not 7:**
   - Controlled studies find little difference between 7-day and 14-day trials.
   - What decides conversion is reaching value before the trial ends.
   - Cue's setup takes days: getting access from clients, then connecting Instagram, LinkedIn and YouTube.
   - Later and Sendible also use 14 days.

## Before building

- **Meta reviewer's test workspace:** must never expire or lock. Exempt it.
- **Workspaces already on Pro:** keep them as they are.
- **Current Free workspaces:** decide between grandfathering them or giving notice.
- **Policy pages:** reword the Terms, About and Refund and Cancellation pages carefully. Razorpay reviewers read them.
- **Pricing pages:** update the homepage cards, the `/pricing` compare table and the pricing FAQ.
- **Reviews:** say whether any change could affect the Meta, LinkedIn, YouTube or Razorpay reviews.
