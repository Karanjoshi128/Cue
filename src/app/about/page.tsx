import type { Metadata } from "next";
import Link from "next/link";
import { CUE_OPERATOR, LegalSection, LegalShell } from "@/components/marketing/site-chrome";

export const metadata: Metadata = {
  title: "About Cue",
  description: "Learn who operates Cue and how its social media scheduling plans work for agencies.",
};

export default function AboutPage() {
  return (
    <LegalShell title="About Cue" category="Company">
      <div className="text-muted-foreground space-y-10 leading-[1.75] [&_a]:underline-offset-2">
        <LegalSection title="Social media scheduling for agencies">
          <p>
            Cue helps teams plan, approve, and schedule posts for their
            clients&apos; Instagram, LinkedIn, and YouTube accounts from one
            calendar. Teams can see what is due to publish and track the
            outcome of each post.
          </p>
        </LegalSection>
        <LegalSection title="Who operates Cue">
          <p>
            Cue is an online software service operated by {CUE_OPERATOR} in
            India. Customers access Cue through a workspace on trycue.space.
          </p>
        </LegalSection>
        <LegalSection title="Plans and support">
          <p>
            Free, Pro, and Agency plans offer different workspace limits for
            clients, teammates, posts, and media. Find the plan that suits your
            team on the{" "}
            <Link className="text-primary underline" href="/#pricing">pricing section</Link>{" "}
            and{" "}
            <Link className="text-primary underline" href="/contact">contact us</Link>{" "}
            for account or billing help.
          </p>
        </LegalSection>
      </div>
    </LegalShell>
  );
}
