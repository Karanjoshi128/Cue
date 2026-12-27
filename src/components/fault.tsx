"use client";

import { useEffect } from "react";
import Link from "next/link";
import { RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SIGN_IN_UNREACHABLE, SIGN_IN_UNREACHABLE_DIGEST } from "@/lib/sign-in-unreachable";

export interface ErrorPageProps {
  error: Error & { digest?: string };
  /** Loads the page again; `reset` would only show the same answer once more. */
  retry: () => void;
}

/** In place of a page that couldn't be shown, with the menu still around it. */
export function Fault({ error, retry, home }: ErrorPageProps & { home: { href: string; label: string } }) {
  useEffect(() => {
    // Surface the error for debugging (Vercel logs / browser console).
    console.error(error);
  }, [error]);

  return (
    <div className="bg-card relative mx-auto max-w-2xl overflow-hidden rounded-2xl border px-6 py-16 text-center sm:px-12">
      <div
        aria-hidden
        className="bg-grid pointer-events-none absolute inset-0 mask-[radial-gradient(ellipse_at_center,black,transparent_70%)]"
      />
      <div className="relative">
        <span className="label-caps inline-flex items-center gap-2">
          <span className="tally text-fault" data-live="true" />
          Fault
        </span>
        <h1 className="headline mt-3 text-4xl">
          We missed a <em>cue.</em>
        </h1>
        <p className="text-muted-foreground mx-auto mt-3 max-w-md text-sm leading-relaxed">
          {error.digest === SIGN_IN_UNREACHABLE_DIGEST ? (
            SIGN_IN_UNREACHABLE
          ) : (
            <>
              This page hit an unexpected error. Try again, and if it keeps
              happening, the details are in the logs
              {error.digest ? (
                <>
                  {" "}
                  under{" "}
                  <code className="bg-muted rounded px-1 font-mono text-xs">
                    {error.digest}
                  </code>
                </>
              ) : null}
              .
            </>
          )}
        </p>
        <div className="mt-7 flex justify-center gap-2">
          <Button onClick={() => retry()}>
            <RotateCw /> Try again
          </Button>
          <Button render={<Link href={home.href} />} variant="outline">
            {home.label}
          </Button>
        </div>
      </div>
    </div>
  );
}
