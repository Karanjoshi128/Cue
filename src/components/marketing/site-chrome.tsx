import Link from "next/link";
import { Logo } from "@/components/brand/logo";
import { ThemeToggle } from "@/components/theme-toggle";
import { HeaderAccount } from "@/components/marketing/account-links";

export const CONTACT_EMAIL = "karan@trycue.space";
export const CUE_OPERATOR = "Karan Joshi";

const NAV = [
  { href: "/#how", label: "How it works" },
  { href: "/#demo", label: "Demo" },
  { href: "/#pricing", label: "Pricing" },
  { href: "/help", label: "Help" },
];

/** Public-site header: logo, section links, sign-in. */
export function SiteHeader() {
  return (
    <header className="bg-background/70 supports-backdrop-filter:bg-background/55 sticky top-0 z-40 border-b backdrop-blur-xl">
      <div className="mx-auto flex h-16 max-w-7xl items-center gap-4 px-4 sm:gap-8 sm:px-8">
        <Link href="/" aria-label="Cue home" className="shrink-0">
          <Logo className="h-7 w-auto sm:h-8" />
        </Link>
        <nav aria-label="Site" className="hidden items-center gap-1 md:flex">
          {NAV.map((n) => (
            <Link
              key={n.href}
              href={n.href}
              className="text-muted-foreground hover:text-foreground rounded-md px-3 py-1.5 text-sm transition-colors"
            >
              {n.label}
            </Link>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-1.5">
          <ThemeToggle />
          <HeaderAccount />
        </div>
      </div>
    </header>
  );
}

/** Public-site footer with the legal links app reviewers look for. */
export function SiteFooter() {
  return (
    <footer className="border-t">
      <div className="mx-auto grid max-w-7xl gap-10 px-5 py-14 sm:px-8 md:grid-cols-[1.4fr_1fr_1fr_1fr]">
        <div className="space-y-3">
          <Logo className="h-8 w-auto" />
          <p className="text-muted-foreground max-w-xs text-sm leading-relaxed">
            Cue is social media scheduling for agencies: LinkedIn, Instagram
            and YouTube for every client, from one calendar.
          </p>
        </div>
        <FooterCol
          title="Product"
          links={[
            { href: "/#how", label: "How it works" },
            { href: "/#demo", label: "Demo" },
            { href: "/#pricing", label: "Pricing" },
            { href: "/help", label: "Help centre" },
            { href: "/login", label: "Sign in" },
          ]}
        />
        <FooterCol
          title="Legal"
          links={[
            { href: "/privacy", label: "Privacy Policy" },
            { href: "/terms", label: "Terms of Service" },
            { href: "/refund-policy", label: "Refunds & cancellations" },
            { href: "/shipping-policy", label: "Shipping & delivery" },
            { href: "/data-deletion", label: "Data deletion" },
          ]}
        />
        <FooterCol
          title="Contact"
          links={[
            { href: "/about", label: "About Cue" },
            { href: "/contact", label: "Contact us" },
            { href: `mailto:${CONTACT_EMAIL}`, label: CONTACT_EMAIL },
          ]}
        />
      </div>
      <div className="border-t">
        <div className="text-muted-foreground mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-5 py-6 font-mono text-[0.6875rem] tracking-wider uppercase sm:px-8">
          <span>© {new Date().getFullYear()} Cue</span>
          <span className="flex items-center gap-3">
            <span className="flex items-center gap-1.5">
              <span className="bg-standby size-1.5 rounded-full" /> Standby
            </span>
            <span className="flex items-center gap-1.5">
              <span className="bg-live size-1.5 rounded-full" /> Go
            </span>
          </span>
        </div>
      </div>
    </footer>
  );
}

function FooterCol({
  title,
  links,
}: {
  title: string;
  links: { href: string; label: string }[];
}) {
  return (
    <div>
      <div className="label-caps mb-4">{title}</div>
      <ul className="space-y-0.5 text-sm">
        {links.map(({ href, label }) => {
          const FooterLink = href === "/login" ? "a" : Link;
          return (
            <li key={href}>
              <FooterLink
                href={href}
                className="text-foreground/80 hover:text-foreground inline-block py-1.5 wrap-anywhere underline-offset-4 transition-colors hover:underline"
              >
                {label}
              </FooterLink>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function LegalSection({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section className="space-y-3">
      <h2 className="headline text-foreground text-[1.75rem]">{title}</h2>
      {children}
    </section>
  );
}

/** Wrapper for the legal pages: site chrome plus an editorial title block. */
export function LegalShell({
  title,
  updated,
  category = "Legal",
  children,
}: {
  title: string;
  updated?: string;
  category?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="bg-background text-foreground min-h-dvh">
      <SiteHeader />
      <main>
        <div className="relative overflow-hidden border-b">
          <div
            aria-hidden
            className="bg-grid pointer-events-none absolute inset-0 mask-[linear-gradient(to_bottom,black,transparent)]"
          />
          <div className="relative mx-auto max-w-3xl px-5 pt-16 pb-12 sm:px-8 sm:pt-24">
            <div className="label-caps">{category}</div>
            <h1 className="headline mt-3 text-5xl sm:text-6xl">{title}</h1>
            {updated && (
              <p className="text-muted-foreground mt-4 font-mono text-xs tracking-wider uppercase">
                Last updated {updated}
              </p>
            )}
          </div>
        </div>
        <article className="mx-auto max-w-3xl px-5 py-14 sm:px-8">
          {children}
        </article>
      </main>
      <SiteFooter />
    </div>
  );
}
