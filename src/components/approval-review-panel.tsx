"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Check, Loader2, Mail, X } from "lucide-react";
import { requestReviewCode, submitReviewDecision } from "@/lib/approval-review-actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

type Choice = "APPROVED" | "CHANGES_REQUESTED";

/** Approve or ask for changes, after confirming the email with a code. */
export function ApprovalReviewPanel(props: {
  token: string;
  hash: string;
  email: string;
  closed: boolean;
  approval: "PENDING" | "APPROVED" | "CHANGES_REQUESTED";
  approvedBy: string | null;
  lastNote: string | null;
  expires: string;
}) {
  const router = useRouter();
  const [choice, setChoice] = useState<Choice | null>(null);
  const [note, setNote] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<Choice | null>(null);
  const [pending, start] = useTransition();

  if (props.closed) {
    return (
      <Panel>
        <p className="text-sm">This post is already publishing or published, so there&apos;s nothing to decide here.</p>
      </Panel>
    );
  }

  if (done) {
    return (
      <Panel tone={done === "APPROVED" ? "good" : "warn"}>
        <p className="font-medium">{done === "APPROVED" ? "Approved. Thank you." : "Sent. Your notes are with the team."}</p>
        <p className="text-muted-foreground mt-1 text-sm">
          {done === "APPROVED"
            ? "It goes out as planned. If it's edited, you'll be asked to approve the new version."
            : "They'll edit the post and send it back to you."}
        </p>
      </Panel>
    );
  }

  function sendCode() {
    setError(null);
    start(async () => {
      const r = await requestReviewCode(props.token);
      if (r.ok) setSentTo(r.data.sentTo);
      else setError(r.error);
    });
  }

  function decide() {
    if (!choice) return;
    setError(null);
    start(async () => {
      const r = await submitReviewDecision({ token: props.token, code, decision: choice, note: note || undefined, hash: props.hash });
      if (r.ok) {
        setDone(choice);
        router.refresh();
      } else setError(r.error);
    });
  }

  return (
    <Panel>
      {props.approval === "APPROVED" && props.approvedBy && (
        <p className="text-live-ink mb-3 text-sm">Already approved by {props.approvedBy}. You can still ask for changes.</p>
      )}
      {props.approval === "CHANGES_REQUESTED" && props.lastNote && (
        <p className="text-muted-foreground mb-3 text-sm">Changes were requested: &ldquo;{props.lastNote}&rdquo;</p>
      )}

      <div className="grid grid-cols-2 gap-2">
        <Button
          variant={choice === "APPROVED" ? "default" : "outline"}
          onClick={() => setChoice("APPROVED")}
          disabled={pending}
          aria-pressed={choice === "APPROVED"}
        >
          <Check /> Approve
        </Button>
        <Button
          variant={choice === "CHANGES_REQUESTED" ? "default" : "outline"}
          onClick={() => setChoice("CHANGES_REQUESTED")}
          disabled={pending}
          aria-pressed={choice === "CHANGES_REQUESTED"}
        >
          <X /> Ask for changes
        </Button>
      </div>

      {choice === "CHANGES_REQUESTED" && (
        <Textarea
          className="mt-3"
          placeholder="What should change?"
          aria-label="What should change?"
          value={note}
          maxLength={2000}
          onChange={(e) => setNote(e.target.value)}
        />
      )}

      {choice && (
        <div className="mt-4 space-y-3 border-t pt-4">
          {!sentTo ? (
            <>
              <p className="text-muted-foreground text-sm">
                To confirm it&apos;s you, we&apos;ll email a 6-digit code to <strong className="text-foreground">{props.email}</strong>.
              </p>
              <Button onClick={sendCode} disabled={pending || (choice === "CHANGES_REQUESTED" && !note.trim())}>
                {pending ? <Loader2 className="animate-spin" /> : <Mail />} Email me a code
              </Button>
            </>
          ) : (
            <form
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                decide();
              }}
            >
              <p className="text-muted-foreground text-sm">We sent a code to {sentTo}. It works for 10 minutes.</p>
              <div className="flex gap-2">
                <Input
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="\d{6}"
                  maxLength={6}
                  placeholder="123456"
                  aria-label="6-digit code"
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
                  className="max-w-40 font-mono tracking-widest"
                />
                <Button type="submit" disabled={pending || code.length !== 6}>
                  {pending && <Loader2 className="animate-spin" />}
                  {choice === "APPROVED" ? "Confirm approval" : "Send changes"}
                </Button>
              </div>
              <button type="button" className="text-muted-foreground text-xs underline" onClick={sendCode} disabled={pending}>
                Send a new code
              </button>
            </form>
          )}
        </div>
      )}

      {error && (
        <p role="alert" className="text-fault-ink mt-3 text-sm">
          {error}
        </p>
      )}
      <p className="text-muted-foreground mt-4 text-xs">This link is for {props.email} and expires on {props.expires}.</p>
    </Panel>
  );
}

function Panel({ children, tone }: { children: React.ReactNode; tone?: "good" | "warn" }) {
  return (
    <section
      aria-label="Your decision"
      className={cn(
        "bg-card rounded-2xl border p-5",
        tone === "good" && "border-live/40",
        tone === "warn" && "border-standby/40",
      )}
    >
      {children}
    </section>
  );
}
