"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Check, CheckCircle2, Loader2, Mail, MessageSquareText, X } from "lucide-react";
import { requestReviewCode, submitReviewDecision } from "@/lib/approval-review-actions";
import { Logo } from "@/components/brand/logo";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

type Choice = "APPROVED" | "CHANGES_REQUESTED";
type Status = "PENDING" | "APPROVED" | "CHANGES_REQUESTED";
type Step = "note" | "send" | "code" | "working" | "done";

interface Props {
  token: string;
  hash: string;
  email: string;
  /** This browser is trusted for the link (emailed button, or a right code before): no code needed. */
  verified: boolean;
  closed: boolean;
  approval: Status;
  clientName: string;
  networks: string;
}

/**
 * The reviewer's decision. A sticky bar keeps Approve / Ask for changes in
 * reach while they look through the preview (bottom of the screen on a phone,
 * top right on a computer). In a trusted browser (opened from Cue's email, or
 * after one right code) Approve is one click and changes need only the note.
 * Otherwise a short dialog confirms the reviewer's email with a 6-digit code.
 */
export function ApprovalDecision(props: Props) {
  const router = useRouter();
  const [choice, setChoice] = useState<Choice | null>(null);
  const [step, setStep] = useState<Step>("send");
  const [note, setNote] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [decided, setDecided] = useState<Choice | null>(null);
  const [pending, start] = useTransition();

  const status: Status = decided ?? props.approval;
  const canDecide = !props.closed;

  function open(c: Choice) {
    setChoice(c);
    setError(null);
    if (c === "CHANGES_REQUESTED") return setStep("note");
    if (props.verified) {
      // One click: the dialog only shows progress and the result.
      setStep("working");
      return decide(c);
    }
    // A code already sent is still good for the other button.
    setStep(sentTo ? "code" : "send");
  }

  function sendCode() {
    setError(null);
    start(async () => {
      const r = await requestReviewCode(props.token);
      if (r.ok) {
        setSentTo(r.data.sentTo);
        setStep("code");
      } else setError(r.error);
    });
  }

  function decide(c: Choice | null = choice) {
    if (!c) return;
    setError(null);
    start(async () => {
      const r = await submitReviewDecision({
        token: props.token,
        code: props.verified ? undefined : code,
        decision: c,
        note: c === "CHANGES_REQUESTED" ? note : undefined,
        hash: props.hash,
      });
      if (r.ok) {
        setDecided(c);
        setStep("done");
        setCode("");
        setSentTo(null);
        router.refresh();
      } else setError(r.error);
    });
  }

  const buttons = (size: "default" | "lg", full?: boolean) => (
    <>
      <Button
        variant="outline"
        size={size}
        className={cn(full && "flex-1")}
        onClick={() => open("CHANGES_REQUESTED")}
      >
        <MessageSquareText /> Ask for changes
      </Button>
      {/* Once approved there's nothing more to approve; changes can still be asked for. */}
      {status !== "APPROVED" && (
        <Button size={size} className={cn(full && "flex-1")} onClick={() => open("APPROVED")}>
          <Check /> Approve
        </Button>
      )}
    </>
  );

  return (
    <>
      <header className="bg-background/85 supports-[backdrop-filter]:bg-background/70 sticky top-0 z-30 border-b backdrop-blur">
        <div className="mx-auto flex h-16 max-w-6xl items-center gap-3 px-5">
          <div className="w-24 shrink-0 [&_img]:max-w-full">
            <Logo />
          </div>
          <span className="bg-border hidden h-5 w-px sm:block" aria-hidden />
          <span className="text-muted-foreground hidden truncate text-sm md:block">
            Review for <span className="text-foreground font-medium">{props.clientName}</span>
          </span>
          <div className="ml-auto flex items-center gap-2">
            <StatusChip status={status} closed={props.closed} />
            {canDecide && <div className="hidden items-center gap-2 sm:flex">{buttons("default")}</div>}
          </div>
        </div>
      </header>

      {canDecide && (
        <div className="bg-background/95 fixed inset-x-0 bottom-0 z-30 flex gap-2 border-t px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur sm:hidden">
          {buttons("lg", true)}
        </div>
      )}

      <Dialog
        open={choice !== null}
        onOpenChange={(o) => {
          if (!o && !pending) {
            setChoice(null);
            setError(null);
          }
        }}
      >
        <DialogContent>
          {step === "done" ? (
            <>
              <DialogHeader className="items-center text-center">
                <CheckCircle2
                  className={cn("size-10", decided === "APPROVED" ? "text-live" : "text-standby")}
                  aria-hidden
                />
                <DialogTitle>{decided === "APPROVED" ? "Approved. Thank you." : "Sent. Your notes are with the team."}</DialogTitle>
                <DialogDescription>
                  {decided === "APPROVED"
                    ? "It goes out as planned. If anyone edits it, you'll be asked to approve the new version."
                    : "They'll make the changes and send it back to you."}
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button onClick={() => setChoice(null)}>Done</Button>
              </DialogFooter>
            </>
          ) : (
            <>
              <DialogHeader>
                <DialogTitle>{choice === "APPROVED" ? "Approve this post" : "Ask for changes"}</DialogTitle>
                <DialogDescription>
                  {choice === "APPROVED"
                    ? props.verified
                      ? `For ${props.clientName} on ${props.networks}.`
                      : `For ${props.clientName} on ${props.networks}. Once you confirm, it can go out as planned.`
                    : "Tell the team what to change. They'll send you the new version to review."}
                </DialogDescription>
              </DialogHeader>

              {!props.verified && <Steps choice={choice} step={step} />}

              {step === "working" && (
                <p className="text-muted-foreground flex items-center gap-2 text-sm" role="status">
                  {pending && <Loader2 className="size-4 animate-spin" aria-hidden />}
                  {pending ? "Approving…" : "That didn't go through."}
                </p>
              )}

              {step === "note" && (
                <div className="space-y-2">
                  <Textarea
                    autoFocus
                    rows={4}
                    placeholder="For example: use the second photo first, and add the class times."
                    aria-label="What should change?"
                    value={note}
                    maxLength={2000}
                    onChange={(e) => setNote(e.target.value)}
                  />
                  <p className="text-muted-foreground text-right text-xs">{note.length}/2000</p>
                </div>
              )}

              {step === "send" && (
                <p className="bg-muted/60 rounded-xl p-3 text-sm leading-relaxed">
                  To confirm it&apos;s you, we&apos;ll email a 6-digit code to{" "}
                  <strong className="text-foreground">{props.email}</strong>.
                </p>
              )}

              {step === "code" && (
                <form
                  id="decision-form"
                  className="space-y-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    decide();
                  }}
                >
                  <label htmlFor="review-code" className="text-sm">
                    Enter the code we sent to <strong>{sentTo ?? props.email}</strong>. It works for 10 minutes.
                  </label>
                  <Input
                    id="review-code"
                    autoFocus
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    pattern="\d{6}"
                    maxLength={6}
                    placeholder="000000"
                    value={code}
                    onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
                    className="h-12 text-center font-mono text-xl tracking-[0.5em]"
                  />
                  <button
                    type="button"
                    className="text-muted-foreground hover:text-foreground text-xs underline underline-offset-2"
                    onClick={sendCode}
                    disabled={pending}
                  >
                    Didn&apos;t get it? Send a new code
                  </button>
                </form>
              )}

              {error && (
                <p role="alert" className="text-fault-ink text-sm">
                  {error}
                </p>
              )}

              <DialogFooter>
                <Button variant="outline" onClick={() => setChoice(null)} disabled={pending}>
                  Cancel
                </Button>
                {step === "note" && props.verified && (
                  <Button onClick={() => decide()} disabled={pending || !note.trim()}>
                    {pending ? <Loader2 className="animate-spin" /> : <X />} Send changes
                  </Button>
                )}
                {step === "note" && !props.verified && (
                  <Button onClick={() => setStep(sentTo ? "code" : "send")} disabled={!note.trim()}>
                    Continue
                  </Button>
                )}
                {step === "working" && !pending && (
                  <Button onClick={() => decide()}>
                    <Check /> Try again
                  </Button>
                )}
                {step === "send" && (
                  <Button onClick={sendCode} disabled={pending}>
                    {pending ? <Loader2 className="animate-spin" /> : <Mail />} Email me the code
                  </Button>
                )}
                {step === "code" && (
                  <Button type="submit" form="decision-form" disabled={pending || code.length !== 6}>
                    {pending ? <Loader2 className="animate-spin" /> : choice === "APPROVED" ? <Check /> : <X />}
                    {choice === "APPROVED" ? "Confirm approval" : "Send changes"}
                  </Button>
                )}
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Where the reviewer is in the 2- or 3-step flow. */
function Steps({ choice, step }: { choice: Choice | null; step: Step }) {
  const steps = choice === "CHANGES_REQUESTED" ? ["Your notes", "Get a code", "Confirm"] : ["Get a code", "Confirm"];
  const at = choice === "CHANGES_REQUESTED" ? ({ note: 0, send: 1, code: 2, working: 2, done: 3 } as const)[step] : ({ note: 0, send: 0, code: 1, working: 1, done: 2 } as const)[step];
  return (
    <ol className="flex items-center gap-2 text-xs" aria-label="Steps">
      {steps.map((s, i) => (
        <li key={s} className="flex items-center gap-2" aria-current={i === at ? "step" : undefined}>
          <span
            className={cn(
              "grid size-5 place-items-center rounded-full text-[10px] font-semibold",
              i < at ? "bg-primary text-primary-foreground" : i === at ? "ring-primary text-primary ring-2" : "bg-muted text-muted-foreground",
            )}
          >
            {i < at ? <Check className="size-3" /> : i + 1}
          </span>
          <span className={i === at ? "text-foreground font-medium" : "text-muted-foreground"}>{s}</span>
          {i < steps.length - 1 && <span className="bg-border h-px w-4" aria-hidden />}
        </li>
      ))}
    </ol>
  );
}

function StatusChip({ status, closed }: { status: Status; closed: boolean }) {
  const [label, tone] = closed
    ? ["Already going out", "bg-muted text-muted-foreground"]
    : status === "APPROVED"
      ? ["Approved", "bg-live/15 text-live-ink"]
      : status === "CHANGES_REQUESTED"
        ? ["Changes asked", "bg-fault/10 text-fault-ink"]
        : ["Waiting for you", "bg-standby/15 text-standby-ink"];
  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium whitespace-nowrap", tone)}>
      <span className="size-1.5 rounded-full bg-current" aria-hidden />
      {label}
    </span>
  );
}
