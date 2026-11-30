/* eslint-disable @typescript-eslint/no-explicit-any */
import { useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { toast } from "sonner";
import { Move } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Legend } from "../TrayGrid";
import { enqueue } from "@/lib/offline";
import { rpc, errMsg, fmt3 } from "@/lib/db";
import { pad, Grid, useEnterKey, type StepProps } from "./shared";

export type LoadCommand =
  | { kind: "next" } | { kind: "all" } | { kind: "toggle"; n: number }
  | { kind: "range"; from: number; to: number } | { kind: "error"; msg: string };

/** What the keyboard box means: "" = go to weighing, "5" = toggle 5, "1-12" = mark a range, "all" / "*" = fill the tray. */
export function parseLoadCommand(raw: string, total: number): LoadCommand {
  const t = raw.trim().toLowerCase().replace(/\s+/g, "");
  if (!t) return { kind: "next" };
  if (t === "all" || t === "*" || t === "a") return { kind: "all" };
  const range = /^(\d+)[-–to]+(\d+)$/.exec(t);
  if (range) {
    const from = Math.min(Number(range[1]), Number(range[2])), to = Math.max(Number(range[1]), Number(range[2]));
    if (from < 1 || to > total) return { kind: "error", msg: `This tray has compartments 1 to ${total}` };
    return { kind: "range", from, to };
  }
  if (/^\d+$/.test(t)) {
    const n = Number(t);
    if (n < 1 || n > total) return { kind: "error", msg: `This tray has compartments 1 to ${total}` };
    return { kind: "toggle", n };
  }
  return { kind: "error", msg: "Type a compartment number, a range like 1-12, or all" };
}

/* ---------------- LOAD ---------------- */
export function LoadStep({ snap, run, refresh, locked, go }: StepProps) {
  const [edit, setEdit] = useState(false);
  const [pending, setPending] = useState<{ from: number; to: number } | null>(null);
  const byComp = new Map(snap.items.map((i) => [i.compartment_no, i]));
  const canLoad = !locked && ["empty", "loaded"].includes(snap.session.status);

  const tap = (n: number) => {
    if (!canLoad) return;
    const item = byComp.get(n);
    if (item?.ser_no != null) return toast.error("This tag already has a tag number — a manager must unseal first");
    if (item?.gross_weight != null) {
      // weighed: clearing needs a reason (logged)
      const reason = prompt(`Clear ${snap.tray.tray_code}-${pad(n)} (gross ${fmt3(Number(item.gross_weight))} g)? Its HUIDs go back to the list.\n\nReason (required):`);
      if (!reason?.trim()) return;
      void (async () => {
        try { await rpc("correct_item", { p_item: item.id, p_reason: reason.trim() }); toast.success(`Compartment ${pad(n)} cleared`); await refresh(); }
        catch (err) { toast.error(errMsg(err)); }
      })();
      return;
    }
    // loaded but not weighed: one tap clears it, no dialog
    void run("set_compartment", { p_session: snap.session.id, p_compartment: n, p_occupied: !item, p_item_id: item?.id ?? crypto.randomUUID() }, `Compartment ${n}`);
  };
  const doMove = () => {
    if (!pending) return;
    const it = byComp.get(pending.from);
    if (it) void run("move_item", { p_item: it.id, p_to: pending.to }, `Move ${pending.from}→${pending.to}`, it.id);
    setPending(null);
  };
  const target = pending ? byComp.get(pending.to) : null;
  const anyWeighed = snap.items.some((i) => i.gross_weight != null);
  const fillAll = () => {
    if (!canLoad || anyWeighed) return;
    const total = snap.tray.rows * snap.tray.columns;
    const ops = [];
    for (let n = 1; n <= total; n++) if (!byComp.has(n))
      ops.push({ fn: "set_compartment", args: { p_session: snap.session.id, p_compartment: n, p_occupied: true, p_item_id: crypto.randomUUID() }, label: `Compartment ${n}`, sublotId: snap.sublot.id });
    void enqueue(ops); // one write — never loses compartments
    toast.success("Every compartment marked — tap the empty ones to clear them");
  };

  // Keyboard: the box keeps the cursor; Enter acts on what was typed, or moves on when empty.
  const [cmd, setCmd] = useState("");
  const boxRef = useRef<HTMLInputElement>(null);
  const total = snap.tray.rows * snap.tray.columns;
  const refocus = () => requestAnimationFrame(() => {
    const el = boxRef.current, a = document.activeElement as HTMLElement | null;
    if (!el || el.disabled || edit) return;
    if (a && a !== el && a !== document.body && (a.matches("input, textarea, select") || a.closest("[role='dialog'], [role='alertdialog']"))) return;
    el.focus({ preventScroll: true });
  });
  useEffect(() => { refocus(); }, [edit]); // eslint-disable-line react-hooks/exhaustive-deps
  const next = () => { if (!snap.items.length) return toast.error("Mark at least one compartment first"); go("weigh"); };
  useEnterKey(!edit, next);
  const onCmd = () => {
    const c = parseLoadCommand(cmd, total);
    if (c.kind === "next") return next();
    if (c.kind === "error") return toast.error(c.msg);
    if (!canLoad) return toast.error("Loading is finished for this tray");
    if (c.kind === "all") fillAll();
    else if (c.kind === "toggle") tap(c.n);
    else {
      const ops = [];
      for (let n = c.from; n <= c.to; n++) if (!byComp.has(n))
        ops.push({ fn: "set_compartment", args: { p_session: snap.session.id, p_compartment: n, p_occupied: true, p_item_id: crypto.randomUUID() }, label: `Compartment ${n}`, sublotId: snap.sublot.id });
      if (ops.length) void enqueue(ops);
      toast.success(`Compartments ${c.from}–${c.to} marked`);
    }
    setCmd("");
  };

  return (
    <div className="space-y-3">
      {!locked && !edit && (
        <div className="space-y-1">
          <Input ref={boxRef} autoFocus aria-label="Compartment number, then Enter"
            className="num h-16 text-3xl font-bold" placeholder="Compartment no. ⏎" value={cmd}
            autoComplete="off" autoCorrect="off" spellCheck={false} enterKeyHint="go"
            onChange={(e) => setCmd(e.target.value)} onBlur={refocus}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); onCmd(); } else if (e.key === "Escape") setCmd(""); }} />
          <p className="text-sm text-muted-foreground">Type a number ⏎ to mark or clear it · <b>1-12</b> ⏎ marks a range · <b>all</b> ⏎ fills the tray · empty ⏎ = next: weighing</p>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <span className="num rounded-lg bg-card px-3 py-2 text-lg font-bold">{snap.loadedCount} in this tray</span>
        <div className="ml-auto flex gap-2">
          {canLoad && <Button variant="outline" className="h-11" disabled={anyWeighed || edit} onClick={fillAll}>Fill whole tray</Button>}
          {!locked && <Button variant={edit ? "default" : "outline"} className="h-11" onClick={() => setEdit(!edit)}><Move className="mr-1 h-4 w-4" />{edit ? "Done editing" : "Edit"}</Button>}
        </div>
      </div>
      <p className="rounded-lg bg-muted p-3 text-base font-semibold">
        {edit ? "Drag a product to another compartment (or tap it, then tap the new spot)." : canLoad ? "Tap every compartment that has a product in it. Tap again to clear it." : "Loading is finished for this tray. Use Edit to move a product."}
      </p>
      <Grid snap={snap} stateOf={(n) => (byComp.has(n) ? "loaded" : "empty")} onTap={(n) => { tap(n); refocus(); }} editMode={edit} onMove={(from, to) => setPending({ from, to })} />
      <Legend only={["empty", "loaded"]} />
      {!locked && (
        <Link to="/station" search={{ sublot: snap.sublot.id }} className="block rounded-xl border-2 border-dashed p-4 text-center text-lg font-bold">Load another tray →</Link>
      )}
      <Button className="h-16 w-full text-xl" disabled={!snap.items.length} onClick={() => go("weigh")}>Next: Weighing →</Button>

      <AlertDialog open={!!pending} onOpenChange={(o) => !o && setPending(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Move product?</AlertDialogTitle>
            <AlertDialogDescription className="text-base">
              Move the product from compartment <b>{pending && pad(pending.from)}</b> to <b>{pending && pad(pending.to)}</b>.
              {target && <> The product in {pending && pad(pending.to)} will move to {pending && pad(pending.from)}.</>}
              {" "}Make sure you move it in the real tray too.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="h-12">Cancel</AlertDialogCancel>
            <AlertDialogAction className="h-12" onClick={doMove}>Yes, move it</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
