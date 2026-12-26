"use client";

import { useEffect } from "react";
import type { ErrorPageProps } from "@/components/fault";
import { PageTrouble, SignInUnreachable } from "@/components/sign-in-unreachable";
import { SIGN_IN_UNREACHABLE_DIGEST } from "@/lib/sign-in-unreachable";

// "Try again" keeps the address, and so what the app asked for. Next's own
// error page would drop it.
export default function Error({ error, retry }: ErrorPageProps) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  if (error.digest === SIGN_IN_UNREACHABLE_DIGEST) return <SignInUnreachable retry={retry} />;
  return (
    <PageTrouble title="This page didn't load" retry={retry}>
      Something went wrong on our side. Try again in a minute. If it keeps happening, tell us
      {error.digest ? (
        <>
          {" "}
          and mention <code className="bg-muted rounded px-1 font-mono text-xs">{error.digest}</code>
        </>
      ) : null}
      .
    </PageTrouble>
  );
}
