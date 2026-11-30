/* eslint-disable @typescript-eslint/no-explicit-any */
import { useNavigate } from "@tanstack/react-router";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { rpc, errMsg } from "@/lib/db";
import { useTraySessions } from "../TraySwitcher";
import { cn } from "@/lib/utils";
import { useEffect, useRef, useState } from "react";
import { huidsDone, useEnterKey, type StepProps, type StepKey } from "./shared";

/* ---------------- FINISH ---------------- */
export function FinishStep({ snap, run, locked, go }: StepProps) {
  const nav = useNavigate();
  const items = snap.items;
  const weighed = items.filter((i) => i.gross_weight != null).length;
  const matched = items.filter((i) => huidsDone(snap, i)).length;
  const holds = items.filter((i) => i.hold_flag).length;
  const ready = items.length > 0 && weighed === items.length && matched === items.length;
  const closed = snap.session.status !== "empty" && snap.session.status !== "loaded";

  const { sessions, isPending, isError } = useTraySessions(snap);
  const nextTray = sessions.find((s) => s.id !== snap.session.id && !s.finished);
  const moreTrays = !!nextTray;

  const Row = ({ label, v, ok, to }: { label: string; v: string; ok: boolean; to: StepKey }) => (
    <button type="button" onClick={() => go(to)} className={cn("flex w-full items-center justify-between rounded-lg border-2 p-4 text-left text-lg", ok ? "border-success" : "border-warning")}>
      <span className="font-semibold">{label}</span><span className="num font-bold">{v} {ok ? "✓" : "→"}</span>
    </button>
  );
  const closeSublot = async () => {
    if (!confirm(`Close sublot ${snap.sublot.lot_no} #${snap.sublot.sublot_no}? All trays must be finished.\n\nEnter = yes`)) return;
    try {
      const pass = await rpc<boolean>("close_sublot", { p_sublot: snap.sublot.id });
      if (pass) toast.success("Check passed — sent to the photographer and the tagging bot"); else toast.error("Check failed — call manager.", { duration: 20000 });
      void nav({ to: "/station" });
    } catch (e) { toast.error(errMsg(e)); }
  };
  const [busy, setBusy] = useState(false);
  const canGo = !locked && !isPending && !isError && (ready || closed) && !busy;
  const primary = async () => {
    if (!canGo) return;
    setBusy(true);
    try {
      if (!closed) await run("close_tray_session", { p_session: snap.session.id }, `Close tray ${snap.tray.tray_code}`);
      // next tray opens at its first unfinished step
      if (nextTray) void nav({ to: "/station/$sessionId", params: { sessionId: nextTray.id } });
      else await closeSublot();
    } finally { setBusy(false); }
  };
  const primaryRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (canGo) primaryRef.current?.focus(); }, [canGo]);
  useEnterKey(canGo, () => void primary());

  return (
    <div className="mx-auto max-w-xl space-y-3">
      <Row label="Loaded" v={`${snap.loadedCount}`} ok={items.length > 0} to="load" />
      <Row label="Weighed" v={`${weighed} / ${items.length}`} ok={items.length > 0 && weighed === items.length} to="weigh" />
      <Row label="HUIDs matched" v={`${matched} / ${items.length}`} ok={items.length > 0 && matched === items.length} to="huid" />
      <Row label="Total net weight" v={`${snap.totalWeight.toFixed(3)} g`} ok={weighed === items.length && items.length > 0} to="weigh" />
      {holds > 0 && <p className="rounded-lg bg-destructive p-3 font-bold text-destructive-foreground">{holds} product(s) on hold — manager will review.</p>}
      {!locked && (
        <Button ref={primaryRef} className="h-16 w-full text-xl" disabled={!canGo} onClick={() => void primary()}>
          {ready || closed ? <>{moreTrays ? "Next tray →" : "Close sublot → photographer"} <span className="ml-2 text-sm opacity-80">⏎</span></> : "Complete the steps above first"}
        </Button>
      )}
      {closed && <p className="rounded-lg bg-success p-4 text-center text-lg font-bold text-success-foreground">Tray {snap.tray.tray_code} is finished.</p>}
      <section className="space-y-2">
        <h3 className="text-lg font-bold">Trays in this sublot</h3>
        {isError && <p className="text-destructive">Tray list unavailable.</p>}
        {sessions.map((s) => <Button key={s.id} variant="outline" className="h-auto min-h-14 w-full justify-between gap-3 whitespace-normal text-left" onClick={() => void nav({ to: "/station/$sessionId", params: { sessionId: s.id }, search: { step: "finish" } })}>
          <span className="text-xl font-bold">{s.code}{s.finished ? " ✓" : ""}</span>
          <span>{s.status.replace(/_/g, " ")} · {s.weighed}/{s.total} weighed · {s.matched}/{s.total} HUIDs</span>
        </Button>)}
      </section>
      <Button variant="outline" className="h-14 w-full" onClick={() => nav({ to: "/station" })}>Back to station</Button>
    </div>
  );
}
