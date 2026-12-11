import type { Metadata } from "next";
import Link from "next/link";
import { CONTACT_EMAIL, CUE_OPERATOR, LegalSection, LegalShell } from "@/components/marketing/site-chrome";

export const metadata: Metadata = {
  title: "Contact Cue",
  description: "Contact Cue for help with your workspace, payments, plan activation, cancellations, and refunds.",
};

export default function ContactPage() {
  const address = process.env.CUE_PUBLIC_BUSINESS_ADDRESS?.trim();
  const phone = process.env.CUE_PUBLIC_SUPPORT_PHONE?.trim();
  const hours = process.env.CUE_PUBLIC_SUPPORT_HOURS?.trim();

  return (
    <LegalShell title="Contact Cue" category="Company">
      <div className="text-muted-foreground space-y-10 leading-[1.75] [&_a]:underline-offset-2">
        <LegalSection title="Customer support">
          <p>
            Cue is operated by {CUE_OPERATOR} in India. For help with your account,
            a payment, or a paid plan, email{" "}
            <a className="text-primary underline" href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>.
          </p>
          <p>
            For billing queries, use the email address associated with your
            Cue workspace and include your workspace name and payment reference.
            Keep passwords, one-time codes, and card details private.
          </p>
          {(address || phone || hours) && (
            <dl className="grid gap-2">
              {address && (
                <div>
                  <dt className="font-semibold text-foreground">Business address</dt>
                  <dd className="whitespace-pre-line">{address}</dd>
                </div>
              )}
              {phone && (
                <div>
                  <dt className="font-semibold text-foreground">Support phone</dt>
                  <dd><a className="text-primary underline" href={`tel:${phone.replace(/[^+0-9]/g, "")}`}>{phone}</a></dd>
                </div>
              )}
              {hours && (
                <div>
                  <dt className="font-semibold text-foreground">Support hours</dt>
                  <dd>{hours}</dd>
                </div>
              )}
            </dl>
          )}
        </LegalSection>
        <LegalSection title="Billing complaints">
          <p>
            If a charge, cancellation, or refund remains unresolved, email{" "}
            <a className="text-primary underline" href={`mailto:${CONTACT_EMAIL}?subject=Cue%20billing%20complaint`}>{CONTACT_EMAIL}</a>{" "}
            with the subject <strong>Cue billing complaint</strong>. Include your
            payment reference and any previous correspondence.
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
