import type { Metadata } from "next";
import Link from "next/link";
import { CONTACT_EMAIL, LegalSection, LegalShell } from "@/components/marketing/site-chrome";

export const metadata: Metadata = {
  title: "Shipping and Delivery Policy",
  description: "How Cue delivers digital plan access after payment and how to get help with activation.",
};

export default function ShippingPolicyPage() {
  return (
    <LegalShell title="Shipping and Delivery Policy" updated="December 7, 2026">
      <div className="text-muted-foreground space-y-10 leading-[1.75] [&_a]:underline-offset-2">
        <LegalSection title="Digital delivery">
          <p>
            Cue is an online software service. Your purchase applies to the
            workspace agreed at the time of purchase and is delivered through
            your Cue account. There are no physical goods or shipping charges.
          </p>
        </LegalSection>
        <LegalSection title="When your plan activates">
          <p>
            We activate your paid plan within one business day after confirming
            your payment. Sign in to Cue and open the workspace you purchased
            the plan for to use its features and limits.
          </p>
        </LegalSection>
        <LegalSection title="Get help with activation">
          <p>
            If your workspace has not been upgraded after one business day,
            email{" "}
            <a className="text-primary underline" href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>{" "}
            with your workspace name and payment reference. See our{" "}
            <Link className="text-primary underline" href="/refund-policy">Refund and Cancellation Policy</Link>{" "}
            if we cannot deliver paid access.
          </p>
        </LegalSection>
      </div>
    </LegalShell>
  );
}
