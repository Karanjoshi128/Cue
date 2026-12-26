"use client";

import { useState, useTransition } from "react";
import { formatDistanceToNow } from "date-fns";
import { toast } from "sonner";
import { Check, Copy, Link2, Mail, X } from "lucide-react";
import { revokeApprovalShare, shareForApproval } from "@/lib/actions";
import { unwrap } from "@/lib/action-result";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

export interface ApprovalLinkLite {
  id: string;
  email: string;
  state: "open" | "expired" | "revoked";
  url: string | null;
  viewedAt: string | null;
  expiresAt: string;
}

export interface ApprovalDecisionLite {
  decision: "PENDING" | "APPROVED" | "CHANGES_REQUESTED";
  actor: string;
  via: string;
  /** For links: "email-link" or "code". */
  verifiedBy?: string | null;
  note: string | null;
  at: string;
}

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success("Link copied");
  } catch {
    toast.error("Couldn't copy. Select the link and copy it by hand.");
  }
}

/** "Share for approval": a private link for one person, who confirms their email before deciding. */
export function ApprovalShareButton({
  postId,
  links,
  disabled,
}: {
  postId: string;
  links: ApprovalLinkLite[];
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [created, setCreated] = useState<{ link: string; emailed: boolean; email: string } | null>(null);
  const [pending, startTransition] = useTransition();
  const live = links.filter((l) => l.state === "open");

  function create() {
    const to = email.trim();
    if (!to) return;
    startTransition(async () => {
      try {
        const r = unwrap(await shareForApproval(postId, to));
        setCreated({ ...r, email: to });
        setEmail("");
        toast.success(r.emailed ? `Sent to ${to}` : "Link ready. Copy it and send it yourself.");
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Couldn't create the link.");
      }
    });
  }

  function revoke(id: string) {
    startTransition(async () => {
      try {
        unwrap(await revokeApprovalShare(id));
        toast.success("Link revoked");
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Couldn't revoke the link.");
      }
    });
  }

  return (
    <>
      <Button size="sm" variant="ghost" disabled={disabled} onClick={() => { setCreated(null); setOpen(true); }}>
        <Link2 /> Share for approval
        {live.length > 0 && <span className="text-muted-foreground tabular-nums">{live.length}</span>}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="min-w-0 sm:max-w-md [&>*]:min-w-0">
          <DialogHeader>
            <DialogTitle>Share for approval</DialogTitle>
            <DialogDescription>
              Email a private link to the person who approves this post. From that email they approve or ask
              for changes in one click. A copied link asks them for a 6-digit code first. The post waits until
              it&apos;s approved, and any edit after that needs a new approval.
            </DialogDescription>
          </DialogHeader>

          <form
            className="flex min-w-0 gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              create();
            }}
          >
            <Input
              type="email"
              required
              autoComplete="off"
              placeholder="approver@client.com"
              aria-label="Approver's email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              disabled={pending}
            />
            <Button type="submit" disabled={pending || !email.trim()}>
              <Mail /> Send
            </Button>
          </form>

          {created && (
            <div className="bg-muted/50 min-w-0 rounded-xl border p-3 text-sm">
              <p className="mb-2 font-medium">
                {created.emailed
                  ? `Emailed to ${created.email}. To share it another way, copy this link; it asks them for a code.`
                  : `Link for ${created.email}. The email may not have gone out, so send it yourself; it asks them for a code.`}
              </p>
              <div className="flex min-w-0 items-center gap-2">
                <code className="bg-background min-w-0 flex-1 truncate rounded-md border px-2 py-1 text-xs">{created.link}</code>
                <Button size="sm" variant="outline" onClick={() => copy(created.link)}>
                  <Copy /> Copy
                </Button>
              </div>
            </div>
          )}

          {links.length > 0 && (
            <div className="min-w-0 space-y-2">
              <p className="label-caps">Links</p>
              <ul className="divide-y rounded-xl border text-sm">
                {links.map((l) => (
                  <li key={l.id} className="flex items-center gap-2 px-3 py-2">
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium">{l.email}</p>
                      <p className="text-muted-foreground text-xs">
                        {l.state === "open"
                          ? `${l.viewedAt ? "Opened" : "Not opened yet"} · expires ${formatDistanceToNow(new Date(l.expiresAt), { addSuffix: true })}`
                          : l.state === "revoked"
                            ? "Revoked"
                            : "Expired"}
                      </p>
                    </div>
                    {l.url && (
                      <>
                        <Button size="icon-sm" variant="ghost" aria-label={`Copy link for ${l.email}`} onClick={() => copy(l.url!)}>
                          <Copy />
                        </Button>
                        <Button size="icon-sm" variant="ghost" aria-label={`Revoke link for ${l.email}`} disabled={pending} onClick={() => revoke(l.id)}>
                          <X />
                        </Button>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

/** The latest decision, shown on the queue card. */
export function ApprovalDecisionNote({ decision }: { decision: ApprovalDecisionLite | null }) {
  if (!decision || decision.decision === "PENDING") return null;
  const approved = decision.decision === "APPROVED";
  return (
    <div
      className={cn(
        "mt-3 flex items-start gap-2 rounded-lg px-3 py-2 text-xs leading-relaxed",
        approved ? "bg-live/10 text-live-ink" : "bg-fault/[0.07] text-fault-ink",
      )}
    >
      {approved ? <Check className="mt-px size-3.5 shrink-0" /> : <X className="mt-px size-3.5 shrink-0" />}
      <span suppressHydrationWarning>
        <strong className="font-semibold">{decision.actor}</strong>{" "}
        {approved ? "approved this" : "asked for changes"}
        {decision.via === "bulk" && " with Approve all"}
        {decision.via === "link"
          ? decision.verifiedBy === "email-link"
            ? " from the approval email"
            : decision.verifiedBy === "code"
              ? " through an approval link (email confirmed with a code)"
              : " through an approval link"
          : ""}{" "}
        {formatDistanceToNow(new Date(decision.at), { addSuffix: true })}.
        {decision.note && <span className="mt-1 block whitespace-pre-wrap">&ldquo;{decision.note}&rdquo;</span>}
      </span>
    </div>
  );
}
