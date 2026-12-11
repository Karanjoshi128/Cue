"use client";

import { useSignedIn } from "@/components/marketing/account-links";
import { LIFT } from "@/components/landing/hover";
import { cn } from "@/lib/utils";

/**
 * The landing's account links. The page is static, so whether the visitor is
 * signed in is read in the browser: signed-in people go to their dashboard,
 * everyone else to sign-in (which also creates the account).
 */

export function NavAccount() {
  const signedIn = useSignedIn();
  return (
    <div className="flex items-center gap-[18px]">
      {!signedIn && (
        <a href="/login" className="hidden text-[15px] font-medium text-white transition-opacity hover:opacity-80 sm:block">
          Sign in
        </a>
      )}
      <a
        href={signedIn ? "/dashboard" : "/login"}
        className={cn(
          "rounded-[10px] bg-white px-[18px] py-2.5 text-[15px] font-bold text-[#1f1b2d] hover:bg-white/90 hover:shadow-[0_10px_24px_-10px_rgb(0_0_0/0.55)]",
          LIFT,
        )}
      >
        {signedIn ? "Open dashboard" : "Start free"}
      </a>
    </div>
  );
}

/** A call to action that links to the visitor's next account step. */
export function AccountCta({
  label,
  signedInLabel = "Open dashboard",
  className,
}: {
  label: React.ReactNode;
  signedInLabel?: React.ReactNode;
  className?: string;
}) {
  const signedIn = useSignedIn();
  return (
    <a href={signedIn ? "/dashboard" : "/login"} className={className}>
      {signedIn ? signedInLabel : label}
    </a>
  );
}
