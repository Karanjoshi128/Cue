import type { Metadata } from "next";
import Link from "next/link";
import { CONTACT_EMAIL, LegalSection, LegalShell } from "@/components/marketing/site-chrome";

export const metadata: Metadata = {
  title: "Contact Cue",
  description: "Contact Cue for help with your workspace, payments, plan activation, cancellations, and refunds.",
};

export default function ContactPage() {
  return (
    <LegalShell title="Contact Cue">
      <div className="text-muted-foreground space-y-10 leading-[1.75] [&_a]:underline-offset-2">
        <LegalSection title="Customer support">
          <p>
            Cue is operated by Karan Joshi in India. For help with your account,
            a payment, or a paid plan, email{" "}
            <a className="text-primary underline" href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>.
          </p>
          <p>
            For billing queries, use the email address associated with your
            Cue workspace and include your workspace name and payment reference.
            Keep passwords, one-time codes, and card details private.
          </p>
        </LegalSection>
        <LegalSection title="Billing policies">
          <ul className="list-disc space-y-2 pl-5">
            <li><Link className="text-primary underline" href="/refund-policy">Refund and Cancellation Policy</Link></li>
            <li><Link className="text-primary underline" href="/shipping-policy">Shipping and Delivery Policy</Link></li>
          </ul>
        </LegalSection>
      </div>
    </LegalShell>
  );
}
