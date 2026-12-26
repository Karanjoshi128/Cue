import Link from "next/link";
import { CloudOff } from "lucide-react";
import { Logo } from "@/components/brand/logo";

const TRY_AGAIN = "bg-foreground text-background rounded-lg px-4 py-2 text-sm font-medium";

/** A whole page, for where there is no app around the one that can't be shown. */
export function PageTrouble({ title, retry, children }: { title: string; retry?: () => void; children: React.ReactNode }) {
  return (
    <main className="bg-canvas grid min-h-dvh place-items-center px-4 py-12">
      <div className="bg-card w-full max-w-md rounded-2xl border p-7 shadow-[0_12px_32px_-12px_rgb(20_20_40/0.12)] sm:p-9">
        <Logo className="h-7 w-auto" />
        <span className="bg-muted mt-8 grid size-11 place-items-center rounded-xl">
          <CloudOff className="text-muted-foreground size-5" aria-hidden />
        </span>
        <h1 className="headline mt-5 text-[1.75rem]">{title}</h1>
        <p className="text-muted-foreground mt-3 text-sm leading-relaxed">{children}</p>
        <div className="mt-7 flex gap-2">
          {retry ? (
            <button type="button" onClick={retry} className={TRY_AGAIN}>
              Try again
            </button>
          ) : (
            // An empty address loads this page again.
            <a href="" className={TRY_AGAIN}>
              Try again
            </a>
          )}
          <Link href="/" className="text-muted-foreground hover:text-foreground rounded-lg px-3 py-2 text-sm">
            Cue home
          </Link>
        </div>
      </div>
    </main>
  );
}

/** Instead of a page, while the sign-in service doesn't answer: sending people to the sign-in page would look as if they had been signed out. */
export function SignInUnreachable({ retry }: { retry?: () => void }) {
  return (
    <PageTrouble title="Cue can't check your sign-in" retry={retry}>
      The sign-in service isn&apos;t answering right now. You&apos;re still signed in, and nothing is lost. Try again in a minute.
    </PageTrouble>
  );
}
