import Link from "next/link";
import { Plus } from "lucide-react";
import type { PricingLimits } from "@/components/landing/pricing-table";

const LINK = "font-semibold text-foreground underline decoration-foreground/30 underline-offset-4 hover:decoration-foreground";

/**
 * Common pricing questions under the plan cards. Answers must match the
 * Terms and the Refund and Cancellation Policy: change those first.
 */
export function PricingFaq({ salesEmail, free }: { salesEmail: string; free: PricingLimits }) {
  const questions: { q: string; a: React.ReactNode }[] = [
    {
      q: "Is the Free plan really free?",
      a: `Yes. Free has no time limit and needs no card. It covers ${free.clients} clients, ${free.members} teammates and ${free.posts} posts a month, so you can try Cue on real accounts before you pay.`,
    },
    {
      q: "Are prices per person or per workspace?",
      a: "Per workspace. Your teammates are included up to your plan's limit, so you don't pay again for each person you invite.",
    },
    {
      q: "How much do I save by paying yearly?",
      a: "Paying yearly takes 20% off the monthly price. You pay for the full year at once, and the card shows that total before you buy.",
    },
    {
      q: "How do I pay?",
      a: "Payments go through Razorpay. You can pay by UPI or card. Prices are in Indian rupees.",
    },
    {
      q: "Can I cancel at any time?",
      a: (
        <>
          Yes. Turn off auto-renew in Settings, under Plan, and you won&apos;t be charged again. Your plan stays active
          until the end of the period you already paid for.
        </>
      ),
    },
    {
      q: "Do you give refunds?",
      a: (
        <>
          We refund duplicate or incorrect charges, and payments for access we couldn&apos;t deliver. The unused part of a
          billing period is generally not refunded when you cancel. The{" "}
          <Link href="/refund-policy" className={LINK}>
            Refund and Cancellation Policy
          </Link>{" "}
          has the details.
        </>
      ),
    },
    {
      q: "What happens if I move to a smaller plan?",
      a: "Nothing is deleted. If you're over the smaller plan's limits, you keep what you have, but you can't add more until you're back under them.",
    },
    {
      q: "I run more than 50 clients. What then?",
      a: (
        <>
          Write to{" "}
          <a href={`mailto:${salesEmail}`} className={LINK}>
            {salesEmail}
          </a>{" "}
          and we&apos;ll set up a plan that fits your roster.
        </>
      ),
    },
    {
      // Also our public statement for YouTube's API Services review: keep it true.
      q: "Can an AI assistant or the API post for me?",
      a: "Yes, on LinkedIn and Instagram. Connect Claude or ChatGPT to Cue, or use Cue's API, to draft and schedule posts. YouTube is different. AI assistants and Cue's API never upload, publish or reply on YouTube, and they never receive YouTube data. They can only draft a YouTube post, and a person approves it in Cue, or through an approval link, before it goes up.",
    },
  ];

  return (
    <div className="mx-auto mt-24 max-w-[860px] sm:mt-28">
      <h3 className="font-display text-center text-[clamp(2rem,5vw,2.75rem)] leading-tight font-extrabold tracking-[-0.03em]">
        Questions about pricing
      </h3>
      <div className="mt-8 border-t border-foreground/15">
        {questions.map(({ q, a }) => (
          <details key={q} className="group border-b border-foreground/15">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-6 px-1 py-5 text-[17px] font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 [&::-webkit-details-marker]:hidden">
              {q}
              <Plus
                aria-hidden
                className="size-5 shrink-0 text-muted-foreground transition-transform duration-200 group-open:rotate-45"
              />
            </summary>
            <p className="max-w-[720px] px-1 pb-6 text-[15px] leading-relaxed text-muted-foreground">{a}</p>
          </details>
        ))}
      </div>
    </div>
  );
}
