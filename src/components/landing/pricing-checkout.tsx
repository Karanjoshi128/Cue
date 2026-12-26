"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import Link from "next/link";
import { CheckCircle2, Loader2 } from "lucide-react";
import { LoginForm } from "@/components/login-form";
import { Turnstile } from "@/components/turnstile";
import { CONTACT_EMAIL } from "@/components/marketing/site-chrome";
import { Button, buttonVariants } from "@/components/ui/button";
import { DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { getCheckoutAccount } from "@/lib/checkout-account";
import {
  confirmCheckout,
  createCheckoutWorkspace,
  startCheckout,
  startGuestCheckout,
  type CheckoutDone,
  type CheckoutStart,
} from "@/lib/billing-actions";
import type { ActionResult } from "@/lib/action-result";
import {
  BILLING_PERIODS,
  cycleRupees,
  formatRupees,
  priceFor,
  PRICING,
  type BillingPeriod,
  type PaidPricingPlan,
  type PlanPrices,
} from "@/lib/pricing";
import { cn } from "@/lib/utils";

type Account = Awaited<ReturnType<typeof getCheckoutAccount>>;

type RazorpayResponse = {
  razorpay_payment_id: string;
  razorpay_subscription_id: string;
  razorpay_signature: string;
};
type RazorpayInstance = {
  open(): void;
  on(event: "payment.failed", handler: (response: { error?: { description?: string } }) => void): void;
};
declare global {
  interface Window {
    Razorpay?: new (options: Record<string, unknown>) => RazorpayInstance;
  }
}

const CHECKOUT_JS = "https://checkout.razorpay.com/v1/checkout.js";

/** Whether Razorpay's own window is showing (its container is on <body>). */
export function razorpayShowing(): boolean {
  return [...document.querySelectorAll<HTMLElement>(".razorpay-container")].some(
    (el) => el.isConnected && getComputedStyle(el).display !== "none",
  );
}

type PageScroll = Record<"html" | "body", Pick<CSSStyleDeclaration, "overflow" | "overflowX" | "overflowY" | "contain" | "position" | "height">>;

/** The page's own scroll styles, before any dialog locks them. */
export function readPageScroll(): PageScroll {
  const pick = (el: HTMLElement) => {
    const { overflow, overflowX, overflowY, contain, position, height } = el.style;
    return { overflow, overflowX, overflowY, contain, position, height };
  };
  return { html: pick(document.documentElement), body: pick(document.body) };
}

/**
 * Puts the page's scroll styles back. Razorpay saves <html>/<body> overflow
 * when it opens and restores it when it closes; if our dialog's scroll lock
 * was on at that moment, Razorpay brings the lock back after the dialog has
 * let go, and the page can't scroll or be clicked. Run once nothing is open.
 */
export function restorePageScroll(saved: PageScroll) {
  if (razorpayShowing() || document.querySelector("[role=dialog]")) return;
  Object.assign(document.documentElement.style, saved.html);
  Object.assign(document.body.style, saved.body);
}

/** Razorpay's checkout script, loaded once, only when someone pays. */
function loadRazorpay(): Promise<void> {
  if (window.Razorpay) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${CHECKOUT_JS}"]`);
    const script = existing ?? document.createElement("script");
    script.addEventListener("load", () => resolve(), { once: true });
    script.addEventListener("error", () => {
      // Drop the failed tag so the next try fetches it again.
      script.remove();
      reject(new Error("Razorpay didn't load."));
    }, { once: true });
    if (!existing) {
      script.src = CHECKOUT_JS;
      script.async = true;
      document.body.appendChild(script);
    }
  });
}
// Who is signed in, fetched once per minute at most: hovering "Get Pro" starts
// it, so by the click the checkout already knows whether it can open Razorpay.
let accountRequest: Promise<Account> | null = null;
let accountAt = 0;
function loadAccount(fresh = false): Promise<Account> {
  if (fresh || !accountRequest || Date.now() - accountAt > 60_000) {
    accountAt = Date.now();
    accountRequest = getCheckoutAccount().catch(() => ({ kind: "unavailable" }) as const);
  }
  return accountRequest;
}

/** Warms the checkout up before the click: the account, then Razorpay's script. */
export function prefetchCheckout() {
  void loadAccount().then((account) => {
    if (account.kind !== "unavailable" && account.payments) loadRazorpay().catch(() => {});
  });
}

/** Common misspellings of big mail domains, for a "Did you mean" hint. */
const DOMAIN_TYPOS: Record<string, string> = {
  "gmial.com": "gmail.com", "gmai.com": "gmail.com", "gamil.com": "gmail.com", "gnail.com": "gmail.com",
  "gmail.co": "gmail.com", "gmail.con": "gmail.com", "gmail.cm": "gmail.com", "gmaill.com": "gmail.com",
  "yahoo.co": "yahoo.com", "yaho.com": "yahoo.com", "yahooo.com": "yahoo.com", "yahoo.con": "yahoo.com",
  "hotmial.com": "hotmail.com", "hotmai.com": "hotmail.com", "hotmail.co": "hotmail.com",
  "outlok.com": "outlook.com", "outlook.co": "outlook.com", "iclod.com": "icloud.com", "icloud.co": "icloud.com",
  "rediffmail.co": "rediffmail.com", "redifmail.com": "rediffmail.com",
};

function suggestEmail(email: string): string | null {
  const at = email.lastIndexOf("@");
  if (at < 1) return null;
  const fixed = DOMAIN_TYPOS[email.slice(at + 1).toLowerCase()];
  return fixed ? `${email.slice(0, at)}@${fixed}` : null;
}

type Step = "review" | "email" | "code" | "workspace" | "payment" | "confirming" | "complete";

const DEMO_WORKSPACES = [
  { id: "demo-agency", name: "Demo Agency" },
  { id: "demo-studio", name: "Demo Studio" },
];

export function PricingCheckout({
  plan,
  prices,
  initialPeriod,
  preview,
  turnstileSiteKey,
  onPayingChange,
}: {
  plan: PaidPricingPlan;
  /** Live monthly prices (set in the admin panel). */
  prices: PlanPrices;
  initialPeriod: BillingPeriod;
  preview: boolean;
  turnstileSiteKey?: string;
  /** True while Razorpay's window is open over this one. */
  onPayingChange?: (paying: boolean) => void;
}) {
  const [period, setPeriod] = useState(initialPeriod);
  const [step, setStep] = useState<Step>("review");
  const [account, setAccount] = useState<Account | null>(null);
  const [accountVersion, setAccountVersion] = useState(0);
  const [workspaceId, setWorkspaceId] = useState("");
  const [demoWorkspace, setDemoWorkspace] = useState("");
  const [error, setError] = useState("");
  const [showLogin, setShowLogin] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<CheckoutDone | null>(null);
  // Pay first (not signed in): their email and the bot check.
  const [guestEmail, setGuestEmail] = useState("");
  const [captcha, setCaptcha] = useState<string | null>(null);
  const [captchaReset, setCaptchaReset] = useState(0);
  // Razorpay opens by itself once per checkout; after that it's the Pay button.
  const autoOpened = useRef(false);
  // The watch on Razorpay's window (see openCheckout); stopped on unmount.
  const watchRef = useRef(0);
  useEffect(() => () => window.clearInterval(watchRef.current), []);

  // Someone with exactly one workspace they can pay for goes straight to
  // Razorpay: the plan and period were picked on the pricing table already.
  const openRazorpayOnce = useEffectEvent((loaded: Account) => {
    if (autoOpened.current || step !== "review") return;
    if (loaded.kind !== "signed-in" || !loaded.payments || loaded.workspaces.length !== 1) return;
    autoOpened.current = true;
    void pay(loaded.workspaces[0].id);
  });

  useEffect(() => {
    if (preview) return;
    let current = true;
    loadAccount(accountVersion > 0).then((loaded) => {
      if (!current) return;
      setAccount(loaded);
      openRazorpayOnce(loaded);
    });
    return () => { current = false; };
  }, [preview, accountVersion]);

  useEffect(() => {
    if (!preview || step !== "confirming") return;
    const timer = window.setTimeout(() => setStep("complete"), 800);
    return () => window.clearTimeout(timer);
  }, [preview, step]);

  const pricing = PRICING[plan];
  const annual = period === "annual";
  const total = cycleRupees(prices, plan, period);
  const workspaces = preview
    ? (demoWorkspace ? [{ id: "new", name: demoWorkspace }] : DEMO_WORKSPACES)
    : account?.kind === "signed-in" ? account.workspaces : [];
  const selectedWorkspace = workspaces.find((workspace) => workspace.id === workspaceId)
    ?? workspaces.find((workspace) => account?.kind === "signed-in" && workspace.id === account.activeWorkspaceId)
    ?? workspaces[0];
  const paymentSubject = encodeURIComponent(`Cue ${pricing.name} payment request`);
  const paymentBody = encodeURIComponent(
    `Plan: ${pricing.name}\nBilling period: ${period}\nWorkspace: ${selectedWorkspace?.name ?? ""}`,
  );
  const payments = account?.kind !== "unavailable" && !!account?.payments;

  async function pay(workspaceId = selectedWorkspace?.id) {
    if (!workspaceId || busy) return;
    setError("");
    setBusy(true);
    const started = await startCheckout({ workspaceId, plan, period }).catch(() => null);
    await openCheckout(started);
  }

  /** Not signed in: pay first; the workspace is made for this email once it's paid. */
  async function guestPay(workspaceName: string) {
    if (busy) return;
    if (turnstileSiteKey && !captcha) return setError("Wait a moment for the browser check, then try again.");
    setError("");
    setBusy(true);
    const started = await startGuestCheckout({ email: guestEmail, workspaceName, plan, period, captcha }).catch(() => null);
    // Each Turnstile token works once.
    setCaptcha(null);
    setCaptchaReset((value) => value + 1);
    await openCheckout(started);
  }

  async function openCheckout(started: ActionResult<CheckoutStart> | null) {
    if (!started?.ok) {
      setBusy(false);
      return setError(started?.error ?? "We couldn't start the payment. Try again.");
    }
    try {
      await loadRazorpay();
    } catch {
      setBusy(false);
      return setError("Razorpay's checkout didn't load. Check your connection and try again.");
    }
    const { keyId, subscriptionId, email, description } = started.data;
    // Razorpay can close without calling back (a failed load, a payment page
    // it opened elsewhere). Watch its window, so this dialog never stays
    // locked behind one that's gone.
    let settled = false;
    let watch = 0;
    const finish = () => {
      settled = true;
      window.clearInterval(watch);
      onPayingChange?.(false);
    };
    const rzp = new window.Razorpay!({
      key: keyId,
      subscription_id: subscriptionId,
      name: "Cue",
      description,
      prefill: { email },
      theme: { color: "#5b3fd6" },
      modal: {
        ondismiss: () => {
          if (settled) return;
          finish();
          setBusy(false);
        },
      },
      handler: async (response: RazorpayResponse) => {
        finish();
        setStep("confirming");
        const confirmed = await confirmCheckout(response).catch(() => null);
        setBusy(false);
        if (!confirmed?.ok) {
          setError(confirmed?.error ?? "We couldn't confirm the payment. If you were charged, email us.");
          return setStep("review");
        }
        setResult(confirmed.data);
        setStep("complete");
      },
    });
    rzp.on("payment.failed", (response) => {
      setError(response.error?.description ?? "The payment failed. You can try again.");
    });
    onPayingChange?.(true);
    rzp.open();
    const openedAt = Date.now();
    let seen = false;
    window.clearInterval(watchRef.current);
    watch = watchRef.current = window.setInterval(() => {
      const showing = razorpayShowing();
      if (showing) seen = true;
      // Gone after it was seen, or never appeared within 20 s.
      if ((seen && !showing) || (!seen && Date.now() - openedAt > 20_000)) {
        if (settled) return;
        finish();
        setBusy(false);
      }
    }, 500);
  }

  /** First-time buyer: make their workspace here, then pay for it. */
  async function createWorkspaceAndPay(name: string) {
    if (busy) return;
    setError("");
    setBusy(true);
    const made = await createCheckoutWorkspace({ name }).catch(() => null);
    setBusy(false);
    if (!made?.ok) return setError(made?.error ?? "We couldn't create the workspace. Try again.");
    autoOpened.current = true;
    setWorkspaceId(made.data.id);
    setAccount((current) => current?.kind === "signed-in" ? { ...current, workspaces: [made.data] } : current);
    void pay(made.data.id);
  }

  return (
    <DialogContent
      className="max-h-[90dvh] overflow-y-auto max-sm:inset-x-0 max-sm:top-auto max-sm:bottom-0 max-sm:max-w-none max-sm:translate-x-0 max-sm:translate-y-0 max-sm:rounded-b-none sm:max-w-lg"
    >
      <DialogHeader className="pr-9">
        <DialogTitle className="text-2xl">Get Cue {pricing.name}</DialogTitle>
        <DialogDescription>
          {preview ? "Checkout preview. No payments or emails are sent." : "Review your plan and billing period."}
        </DialogDescription>
      </DialogHeader>

      {step === "review" && (
        <>
          <fieldset className="grid grid-cols-2 gap-1 rounded-full border border-border bg-muted p-1">
            <legend className="sr-only">Checkout billing period</legend>
            {BILLING_PERIODS.map((option) => (
              <label key={option} className="cursor-pointer">
                <input
                  type="radio"
                  name="checkout-billing"
                  className="peer sr-only"
                  checked={option === period}
                  onChange={() => setPeriod(option)}
                />
                <span className={cn(
                  "block rounded-full px-3 py-2 text-center text-sm font-semibold peer-focus-visible:outline-2",
                  option === period ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground",
                )}>{option === "annual" ? "Annual" : "Monthly"}</span>
              </label>
            ))}
          </fieldset>
          <div className="rounded-2xl border border-border bg-card p-4" aria-live="polite">
            <p className="text-sm text-muted-foreground">{preview ? "Due today in preview" : "Plan price in INR"}</p>
            <p className="mt-1 font-display text-3xl font-extrabold tracking-tight">{formatRupees(total)}</p>
            <p className="mt-1 text-sm text-muted-foreground">
              {annual ? `${formatRupees(priceFor(prices, plan, "annual"))} per month equivalent. Billed yearly.` : "Billed monthly."}
            </p>
          </div>

          {selectedWorkspace && (
            <label className="grid gap-2 font-medium">
              Workspace
              {workspaces.length === 1 ? (
                <span className="text-sm text-muted-foreground">{selectedWorkspace.name}</span>
              ) : (
                <select
                  className="h-11 rounded-lg border border-input bg-background px-3 text-sm"
                  value={selectedWorkspace.id}
                  onChange={(event) => setWorkspaceId(event.target.value)}
                >
                  {workspaces.map((workspace) => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
                </select>
              )}
            </label>
          )}

          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          {preview ? (
            <div className="grid gap-2">
              <Button size="xl" onClick={() => { setError(""); setStep("payment"); }}>
                Pay {formatRupees(total)} in preview
              </Button>
              {!demoWorkspace && (
                <Button variant="ghost" onClick={() => { setError(""); setStep("email"); }}>Try the new-customer flow</Button>
              )}
            </div>
          ) : (
            <div className="grid gap-3">
              {account?.kind === "signed-out" && showLogin ? (
                <>
                  {payments && (
                    <p className="text-sm text-muted-foreground">
                      Sign in to pay for a workspace you already have.{" "}
                      <button type="button" className="font-medium text-foreground underline underline-offset-2" onClick={() => setShowLogin(false)}>
                        Pay for a new one instead
                      </button>
                    </p>
                  )}
                  <LoginForm
                    turnstileSiteKey={turnstileSiteKey}
                    onSignedIn={() => { setShowLogin(false); setAccount(null); setAccountVersion((value) => value + 1); }}
                  />
                </>
              ) : account === null ? (
                <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 aria-hidden className="size-4 animate-spin" /> Checking your account…
                </p>
              ) : payments && account.kind === "signed-out" ? (
                <form
                  className="grid gap-3"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void guestPay(String(new FormData(event.currentTarget).get("workspace") ?? ""));
                  }}
                >
                  <label className="grid gap-2 font-medium">
                    Your email
                    <Input
                      type="email"
                      name="email"
                      autoComplete="email"
                      placeholder="you@agency.com"
                      required
                      maxLength={254}
                      value={guestEmail}
                      onChange={(event) => { setGuestEmail(event.target.value.trim()); setError(""); }}
                    />
                  </label>
                  {suggestEmail(guestEmail) && (
                    <p className="text-sm">
                      Did you mean{" "}
                      <button type="button" className="font-semibold underline underline-offset-2" onClick={() => setGuestEmail(suggestEmail(guestEmail)!)}>
                        {suggestEmail(guestEmail)}
                      </button>
                      ?
                    </p>
                  )}
                  <label className="grid gap-2 font-medium">
                    Workspace name
                    <Input name="workspace" placeholder="Your agency" required maxLength={60} />
                  </label>
                  <p className="text-sm text-muted-foreground">
                    Your Cue login will be {guestEmail.includes("@") ? <strong className="text-foreground">{guestEmail}</strong> : "this email"}:
                    after paying, sign in with it to start. Renews automatically {annual ? "every year" : "every month"} until
                    you cancel in Settings.
                  </p>
                  {turnstileSiteKey && (
                    <Turnstile
                      siteKey={turnstileSiteKey}
                      resetKey={captchaReset}
                      onToken={setCaptcha}
                      onError={() => setError("The browser check didn't load. Refresh the page and try again.")}
                    />
                  )}
                  <Button size="xl" type="submit" disabled={busy}>
                    {busy && <Loader2 aria-hidden className="size-4 animate-spin" />}
                    Continue to pay {formatRupees(total)}
                  </Button>
                  <p className="text-sm text-muted-foreground">
                    Already use Cue?{" "}
                    <button type="button" className="font-medium text-foreground underline underline-offset-2" onClick={() => { setError(""); setShowLogin(true); }}>
                      Sign in
                    </button>{" "}
                    to pay for one of your workspaces.
                  </p>
                </form>
              ) : payments && account.kind === "signed-in" && !selectedWorkspace ? (
                <form
                  className="grid gap-3"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void createWorkspaceAndPay(String(new FormData(event.currentTarget).get("workspace") ?? ""));
                  }}
                >
                  <label className="grid gap-2 font-medium">
                    Name your workspace
                    <Input name="workspace" placeholder="Your agency" required maxLength={60} autoFocus />
                  </label>
                  <p className="text-sm text-muted-foreground">
                    Cue {pricing.name} goes on this workspace. Renews automatically {annual ? "every year" : "every month"} until
                    you cancel in Settings. To pay for a workspace someone else runs, ask its admin.
                  </p>
                  <Button size="xl" type="submit" disabled={busy}>
                    {busy && <Loader2 aria-hidden className="size-4 animate-spin" />}
                    Continue to pay {formatRupees(total)}
                  </Button>
                </form>
              ) : payments && account.kind === "signed-in" ? (
                <>
                  <p className="text-sm text-muted-foreground">
                    Renews automatically {annual ? "every year" : "every month"} until you cancel. Cancel any time
                    in Settings; you keep the plan until the end of the period you paid for.
                  </p>
                  <Button size="xl" onClick={() => void pay()} disabled={busy}>
                    {busy && <Loader2 aria-hidden className="size-4 animate-spin" />}
                    Pay {formatRupees(total)} with Razorpay
                  </Button>
                </>
              ) : (
                <>
                  <p className="text-sm text-muted-foreground">
                    Request payment instructions by email. We’ll confirm the workspace, billing period, and total including any applicable taxes before you pay.
                  </p>
                  <Button
                    size="xl"
                    render={<a href={`mailto:${CONTACT_EMAIL}?subject=${paymentSubject}&body=${paymentBody}`} />}
                  >
                    Request payment instructions
                  </Button>
                  {account?.kind === "signed-out" && (
                    <Button variant="ghost" onClick={() => setShowLogin(true)}>Sign in to choose a workspace</Button>
                  )}
                </>
              )}
            </div>
          )}
          <nav aria-label="Checkout policies" className="flex flex-wrap gap-x-4 gap-y-2 text-xs text-muted-foreground [&_a]:underline [&_a]:underline-offset-2">
            <Link href="/terms" target="_blank" rel="noopener">Terms</Link>
            <Link href="/privacy" target="_blank" rel="noopener">Privacy</Link>
            <Link href="/refund-policy" target="_blank" rel="noopener">Refunds and cancellations</Link>
            <Link href="/shipping-policy" target="_blank" rel="noopener">Delivery</Link>
          </nav>
        </>
      )}

      {step === "email" && (
        <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); setStep("code"); }}>
          <label className="grid gap-2 font-medium">
            Work email
            <Input type="email" placeholder="you@example.com" required autoComplete="off" />
          </label>
          <Button type="submit">Continue with a test code</Button>
          <Button type="button" variant="ghost" onClick={() => setStep("review")}>Back to review</Button>
        </form>
      )}

      {step === "code" && (
        <form className="grid gap-3" onSubmit={(event) => {
          event.preventDefault();
          setError("");
          setStep("workspace");
        }}>
          <p className="text-muted-foreground">Use the preview code <strong>123456</strong>.</p>
          <label className="grid gap-2 font-medium">
            Sign-in code
            <Input required inputMode="numeric" pattern="123456" title="Enter the preview code 123456" maxLength={6} />
          </label>
          <Button type="submit">Verify code</Button>
          <Button type="button" variant="ghost" onClick={() => setStep("email")}>Change email</Button>
        </form>
      )}

      {step === "workspace" && (
        <form className="grid gap-3" onSubmit={(event) => {
          event.preventDefault();
          const name = String(new FormData(event.currentTarget).get("workspace") ?? "").trim();
          if (!name) return setError("Enter a workspace name.");
          setDemoWorkspace(name);
          setWorkspaceId("new");
          setError("");
          setStep("review");
        }}>
          <label className="grid gap-2 font-medium">
            Workspace name
            <Input name="workspace" placeholder="Your agency" required maxLength={60} />
          </label>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <Button type="submit">Continue to review</Button>
        </form>
      )}

      {step === "payment" && (
        <div className="grid gap-3">
          <p className="text-muted-foreground">Razorpay payment preview for {selectedWorkspace?.name}.</p>
          <p className="font-display text-3xl font-extrabold">{formatRupees(total)}</p>
          <Button onClick={() => setStep("confirming")}>Simulate successful payment</Button>
          <Button variant="outline" onClick={() => {
            setError("The test payment failed. Your selection is saved and you can retry.");
            setStep("review");
          }}>Simulate failed payment</Button>
          <Button variant="ghost" onClick={() => setStep("review")}>Back to review</Button>
        </div>
      )}

      {step === "confirming" && (
        <p role="status" className="flex items-center gap-2 py-4">
          <Loader2 aria-hidden className="size-4 animate-spin" /> {preview ? "Confirming test payment…" : "Confirming your payment…"}
        </p>
      )}

      {step === "complete" && (
        <div className="grid gap-3" role="status">
          <p className="flex items-center gap-2 text-lg font-semibold">
            <CheckCircle2 aria-hidden className="size-5 text-[#168550]" /> {preview ? "Demo upgrade complete" : "You're all set"}
          </p>
          <p className="text-muted-foreground">
            {preview
              ? `The preview applied Cue ${pricing.name} to ${selectedWorkspace?.name}.`
              : result?.signInEmail !== undefined
                ? result.workspace
                  ? `${result.workspace} is on Cue ${result.plan}. Sign in with ${result.signInEmail} to start${result.emailed ? "; we've emailed you the details" : ""}.` +
                    (result.existingAccount ? " It's in your workspace menu." : "")
                  : `Payment received. We'll email ${result.signInEmail || "you"} as soon as your workspace is ready, usually within minutes.`
                : result?.active
                  ? `${result.workspace} is on Cue ${result.plan}. A receipt is on its way from Razorpay.`
                  : "Payment received. Your plan switches on within a few minutes; we'll email you if anything needs a look."}
          </p>
          {result?.signInEmail && result.workspace ? (
            <a href="/login" className={buttonVariants({ size: "xl" })}>Sign in to Cue</a>
          ) : (
            <DialogClose render={<Button />}>Done</DialogClose>
          )}
        </div>
      )}
    </DialogContent>
  );
}
