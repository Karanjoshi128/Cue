import type { Metadata } from "next";
import Link from "next/link";
import { CONTACT_EMAIL, LegalSection, LegalShell } from "@/components/marketing/site-chrome";

export const metadata: Metadata = {
  title: "Refund and Cancellation Policy",
  description: "How to cancel a paid Cue plan, request a refund, and check when your refund will arrive.",
};

export default function RefundPolicyPage() {
  return (
    <LegalShell title="Refund and Cancellation Policy" updated="December 7, 2026">
      <div className="text-muted-foreground space-y-10 leading-[1.75] [&_a]:underline-offset-2">
        <LegalSection title="Cancel a paid plan">
          <p>
            A workspace administrator can request cancellation by emailing{" "}
            <a className="text-primary underline" href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>{" "}
            from the email address they use for Cue. Include your workspace name.
            If you enabled automatic renewal, send the request before your
            renewal date to stop the next charge. We confirm cancellation by
            email. Paid access continues through the end of the period you
            already paid for.
          </p>
        </LegalSection>
        <LegalSection title="When we issue refunds">
          <p>
            We refund confirmed duplicate or incorrect charges and payments for
            paid access we could not deliver. The unused portion of an active
            billing period is generally non-refundable when you cancel.
            Your rights under applicable law still apply.
          </p>
        </LegalSection>
        <LegalSection title="Request a refund">
          <p>
            Email{" "}
            <a className="text-primary underline" href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>{" "}
            with your workspace name, payment reference, and the reason for the
            request. We aim to review the request and initiate approved
            refunds within three business days of receiving those details.
            We send approved refunds to the original payment method. They
            typically appear within five to seven business days after we
            initiate the refund.
          </p>
        </LegalSection>
        <p>
          See how we provide paid access in our{" "}
          <Link className="text-primary underline" href="/shipping-policy">Shipping and Delivery Policy</Link>.
        </p>
      </div>
    </LegalShell>
  );
}
