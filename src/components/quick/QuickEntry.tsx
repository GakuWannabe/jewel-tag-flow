import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Pencil, Trash2, X } from "lucide-react";
import { AppShell, StatusBadge } from "@/components/AppShell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAuth } from "@/lib/auth";
import { rpc, errMsg, fmt3 } from "@/lib/db";
import { useSync } from "@/lib/offline";
import { useMasters } from "@/routes/_authenticated/manager/lots.index";
import { LinesEditor } from "./LinesEditor";
import {
  QUICK_EDITABLE, cleanWeight, huidEnter, lineKey, lineSummary, lineToDraft, linesPayload, rememberLines, useQuickPacket,
  type LineDraft, type QuickLine, type QuickRow, type QuickSnap,
} from "@/lib/quick";
import { cn } from "@/lib/utils";

let audio: AudioContext | null = null;
function beep(ok: boolean) {
  try {
    audio ??= new AudioContext();
    const o = audio.createOscillator(), g = audio.createGain();
    o.frequency.value = ok ? 1200 : 220; o.type = ok ? "sine" : "square";
    g.gain.value = 0.08; o.connect(g); g.connect(audio.destination);
    o.start(); o.stop(audio.currentTime + (ok ? 0.08 : 0.18));
  } catch { /* no audio */ }
}

/** One packet, one screen: pick a line, then Gross ⏎ Less ⏎ Narration ⏎ HUID ⏎ per tag. */
export function QuickScreen({ sublotId }: { sublotId: string }) {
  const { snap, error, refresh, run, pendingCount } = useQuickPacket(sublotId);
  const { has } = useAuth();
  if (error && !snap) return <AppShell title="Quick entry" back="/quick"><p className="text-destructive">{error}</p></AppShell>;
  if (!snap) return <AppShell title="Quick entry" back="/quick"><p>Loading…</p></AppShell>;
  return <QuickEntry key={sublotId} snap={snap} run={run} refresh={refresh} pendingCount={pendingCount} isMgr={has("manager")} />;
}

type Field = "gross" | "less" | "narr" | "huid";

function QuickEntry({ snap, run, refresh, pendingCount, isMgr }: {
  snap: QuickSnap; run: (fn: string, args: Record<string, unknown>, label: string, itemId?: string) => Promise<void>;
  refresh: () => Promise<void>; pendingCount: number; isMgr: boolean;
}) {
  const nav = useNavigate();
  const { status } = useSync();
  const online = status !== "offline";
  const locked = !QUICK_EDITABLE.includes(snap.sublot.status);
  const lines = snap.lines;
  const byNo = useMemo(() => new Map(lines.map((l) => [l.line_no, l])), [lines]);

  const [lineNo, setLineNoState] = useState<number>(lines[0]?.line_no ?? 1);
  const line: QuickLine | undefined = byNo.get(lineNo) ?? lines[0];
  // narration remembered per line: typed once, carried to the next row of that line
  const narrMemo = useRef(new Map<number, string>());
  const narrFor = (n: number) => narrMemo.current.get(n) ?? byNo.get(n)?.narration ?? "";

  const [editing, setEditing] = useState<string | null>(null);
  const [gross, setGross] = useState("");
  const [less, setLess] = useState("0.000");
  const [narr, setNarr] = useState(() => narrFor(lineNo));
  const [huids, setHuidsState] = useState<string[]>([]);
  const huidsRef = useRef<string[]>([]);
  const setHuids = (h: string[]) => { huidsRef.current = h; setHuidsState(h); };
  const refs = { gross: useRef<HTMLInputElement>(null), less: useRef<HTMLInputElement>(null), narr: useRef<HTMLInputElement>(null), huid: useRef<HTMLInputElement>(null) };
  const sendRef = useRef<HTMLButtonElement>(null);
  const focus = (f: Field) => setTimeout(() => { refs[f].current?.focus(); refs[f].current?.select(); }, 0);

  const setLine = (n: number) => {
    if (!byNo.has(n)) { beep(false); toast.error(`There is no line ${n}`); return; }
    setLineNoState(n);
    setNarr(narrFor(n));
  };

  // Alt+1..9 switches the line from anywhere on the screen, without leaving the box
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const n = lineKey(e);
      if (n == null || locked) return;
      e.preventDefault();
      setLine(n);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });
  useEffect(() => { if (!locked) focus("gross"); }, [locked]); // eslint-disable-line react-hooks/exhaustive-deps

  const rows = snap.rows;
  const taken = useMemo(() => new Set(rows.filter((r) => r.id !== editing).flatMap((r) => r.huids)), [rows, editing]);
  const g = Number(gross || 0), l = Number(less || 0);
  const net = +(g - l).toFixed(3);
  const allowed = line?.allowed_pcs ?? [1];

  const reset = () => {
    setEditing(null); setGross(""); setLess("0.000"); setHuids([]); setNarr(narrFor(lineNo));
    if (refs.huid.current) refs.huid.current.value = "";
    focus("gross");
  };

  const save = async (finalHuids: string[]) => {
    if (locked || !line) return;
    if (!(g > 0)) { beep(false); toast.error("Enter gross weight"); return focus("gross"); }
    if (l < 0 || l >= g) { beep(false); toast.error("Less weight must be below gross"); return focus("less"); }
    if (!allowed.includes(finalHuids.length)) { beep(false); toast.error(`${line.product_name} needs ${allowed.join(" or ")} HUID(s) per tag`); return focus("huid"); }
    const id = editing ?? crypto.randomUUID();
    const n = narr.trim().toUpperCase();
    narrMemo.current.set(line.line_no, n);
    await run("quick_save_item", {
      p_item: id, p_sublot: snap.sublot.id, p_line: line.line_no, p_gross: +g.toFixed(3), p_less: +l.toFixed(3), p_narration: n, p_huids: finalHuids,
    }, `${line.product_name} ${fmt3(g)} g`, id);
    beep(true);
    reset();
  };

  const onHuidKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const box = e.currentTarget;
    if (e.key === "Enter") {
      e.preventDefault();
      // read and clear the box synchronously: a scanner can send the next HUID before React re-renders
      const typed = box.value; box.value = "";
      const r = huidEnter(allowed, huidsRef.current, typed, taken);
      if (r.kind === "error") { beep(false); toast.error(r.message); return; }
      if (r.kind === "save") return void save(huidsRef.current);
      setHuids(r.huids);
      if (r.save) void save(r.huids); else beep(true);
    } else if (e.key === "Backspace" && box.value === "" && huidsRef.current.length) {
      e.preventDefault();
      setHuids(huidsRef.current.slice(0, -1));
    } else if (e.key === "Escape") {
      e.preventDefault();
      if (box.value) box.value = ""; else reset();
    }
  };

  const weightBox = (f: "gross" | "less", label: string, value: string, set: (v: string) => void, next: Field) => (
    <label className="flex-1 rounded-lg border-4 border-border bg-card p-2 focus-within:border-ring focus-within:bg-accent/30">
      <span className="text-xs font-bold uppercase text-muted-foreground">{label}</span>
      <input ref={refs[f]} type="text" inputMode="decimal" autoComplete="off" disabled={locked} value={value} placeholder="0.000"
        enterKeyHint="next" aria-label={label}
        className="num w-full bg-transparent text-3xl font-bold outline-none"
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => { const v = cleanWeight(e.target.value); if (v != null) set(v); }}
        onKeyDown={(e) => {
          if (e.key === "Escape") { e.preventDefault(); return reset(); }
          if (e.key !== "Enter") return;
          e.preventDefault();
          // empty Gross + Enter on a fresh row: the packet is done, go to Send
          if (f === "gross" && !value && !editing && rows.length) return sendRef.current?.focus();
          if (f === "less" && value === "") set("0.000");
          focus(next);
        }} />
    </label>
  );

  const startEdit = (r: QuickRow) => {
    if (locked) return;
    setEditing(r.id); setLineNoState(r.line_no); setGross(fmt3(r.gross)); setLess(fmt3(r.less)); setNarr(r.narration); setHuids(r.huids);
    focus("gross");
  };
  const del = (r: QuickRow) => {
    if (!confirm(`Delete row ${r.row_no ?? ""} (${fmt3(r.gross)} g, ${r.huids.join(", ")})? Use this only for a row typed by mistake.`)) return;
    void run("quick_delete_item", { p_item: r.id }, `Delete row ${r.row_no ?? ""}`, r.id);
    if (editing === r.id) reset();
  };

  const [sending, setSending] = useState(false);
  const send = async () => {
    if (!rows.length) return toast.error("No rows yet");
    if (pendingCount) return toast.error("Some rows are still saving — wait for the sync to finish");
    if (!online) return toast.error("Offline — sending needs the internet");
    if (!snap.hasTotals && !isMgr) return toast.error("The manager has not entered this packet's totals yet. Call the manager.");
    if (!confirm(`Send ${rows.length} tag${rows.length === 1 ? "" : "s"} to the bot? Rows can't be changed after this.`)) return;
    setSending(true);
    try {
      const ok = await rpc<boolean>("send_quick_packet", { p_sublot: snap.sublot.id });
      if (ok) { toast.success(`${snap.sublot.lot_no} sent — the bot can tag it now`); void nav({ to: "/quick" }); }
      else { beep(false); toast.error("The count does not match. The packet is halted — call the manager."); await refresh(); }
    } catch (e) { toast.error(errMsg(e)); } finally { setSending(false); }
  };

  const pcs = rows.reduce((a, r) => a + r.huids.length, 0);
  const sorted = [...rows].sort((a, b) => (b.row_no ?? 1e9) - (a.row_no ?? 1e9));
  const editingRow = rows.find((r) => r.id === editing);

  return (
    <AppShell title={`${snap.sublot.branch_code} · ${snap.sublot.lot_no} · Quick entry`} back="/quick">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <StatusBadge status={snap.sublot.status} />
        {!snap.hasTotals && <span className="rounded bg-warning px-2 py-0.5 text-sm font-bold text-warning-foreground">No totals — only a manager can send</span>}
        {snap.sublot.status === "halted" && (
          <span className="rounded bg-destructive px-2 py-0.5 text-sm font-bold text-destructive-foreground">
            Halted — the count did not match. {isMgr ? <Link className="underline" to="/manager/sublot/$id" params={{ id: snap.sublot.id }}>Open for override / reopen</Link> : "Call the manager."}
          </span>
        )}
      </div>

      {/* lines: Alt+number */}
      <div className="mb-3 flex flex-wrap gap-2" role="radiogroup" aria-label="Line">
        {lines.map((ln) => (
          <button key={ln.line_no} type="button" role="radio" aria-checked={ln.line_no === line?.line_no} disabled={locked}
            onClick={() => { setLine(ln.line_no); focus("gross"); }}
            className={cn("flex items-center gap-2 rounded-xl border-2 px-3 py-2 text-left", ln.line_no === line?.line_no ? "border-primary bg-primary text-primary-foreground" : "bg-card")}>
            <span className="num text-xl font-extrabold">{ln.line_no}</span>
            <span className="text-sm font-semibold leading-tight">{lineSummary(ln)}</span>
            <kbd className="ml-1 hidden rounded border px-1 text-[10px] opacity-70 sm:inline">Alt+{ln.line_no}</kbd>
          </button>
        ))}
      </div>

      {!locked && line && (
        <div className={cn("mb-4 space-y-3 rounded-xl border-2 p-3", editing ? "border-warning bg-warning/10" : "bg-card")}>
          <div className="flex items-center justify-between">
            <span className="text-2xl font-extrabold">{editing ? `Editing row ${editingRow?.row_no ?? ""}` : `Row ${rows.length + 1}`} · {line.product_name}</span>
            {editing && <Button variant="ghost" onClick={reset}><X className="mr-1 h-4 w-4" />Cancel (Esc)</Button>}
          </div>
          <div className="flex gap-2">
            {weightBox("gross", "Gross g", gross, setGross, "less")}
            {weightBox("less", "Less g", less, setLess, "narr")}
            <div className="flex-1 rounded-lg bg-muted p-2"><div className="text-xs font-bold uppercase text-muted-foreground">Net g</div><div className="num text-3xl font-bold">{fmt3(net)}</div></div>
          </div>
          <label className="block"><span className="text-xs font-bold uppercase text-muted-foreground">Narration</span>
            <Input ref={refs.narr} className="h-12 text-lg uppercase" value={narr} enterKeyHint="next" aria-label="Narration"
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => setNarr(e.target.value.toUpperCase())}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); focus("huid"); } else if (e.key === "Escape") { e.preventDefault(); reset(); } }} />
          </label>
          <div>
            <span className="text-xs font-bold uppercase text-muted-foreground">HUID {allowed.length === 1 && allowed[0] === 1 ? "" : `(${allowed.join(" or ")} per tag)`} — Enter saves the row</span>
            <div className="flex flex-wrap items-center gap-2">
              {huids.map((h) => <span key={h} className="num rounded-lg bg-primary px-3 py-2 text-xl font-bold text-primary-foreground">{h}</span>)}
              <input ref={refs.huid} type="text" autoComplete="off" autoCapitalize="characters" spellCheck={false} maxLength={6} enterKeyHint="done"
                aria-label="HUID" placeholder={huids.length ? "next HUID, or Enter" : "HUID"}
                className="num h-14 w-48 rounded-lg border-4 border-border bg-background px-3 text-2xl font-bold uppercase outline-none focus:border-ring"
                onKeyDown={onHuidKey} />
            </div>
          </div>
          <Button className="h-14 w-full text-lg font-bold" onClick={() => {
            const box = refs.huid.current; const typed = box?.value ?? ""; if (box) box.value = "";
            if (!typed) return void save(huidsRef.current);
            const r = huidEnter(allowed, huidsRef.current, typed, taken);
            if (r.kind === "error") { beep(false); toast.error(r.message); return; }
            const next = r.kind === "add" ? r.huids : huidsRef.current;
            setHuids(next); void save(next);
          }}>{editing ? "Save changes" : "Save row"}</Button>
          <p className="text-xs text-muted-foreground">Gross ⏎ Less ⏎ Narration ⏎ HUID ⏎ · Alt+1…{lines.length} switches line · Esc clears · ⌫ in an empty HUID box removes the last HUID · Enter on an empty Gross goes to Send</p>
        </div>
      )}

      <div className="mb-3 flex flex-wrap items-center gap-3 rounded-xl bg-muted/60 p-3">
        <span className="num text-lg font-bold">{rows.length} tag{rows.length === 1 ? "" : "s"} · {pcs} pc{pcs === 1 ? "" : "s"}</span>
        {pendingCount > 0 && <span className="text-sm font-semibold text-warning-foreground">{pendingCount} saving…</span>}
        {!locked && (
          <Button ref={sendRef} className="ml-auto h-12 px-6 text-lg font-bold" disabled={sending || !rows.length} onClick={() => void send()}>
            Send to bot ⏎
          </Button>
        )}
      </div>

      <div className="overflow-x-auto rounded-xl border-2">
        <table className="w-full text-left text-sm">
          <thead className="bg-muted text-xs uppercase"><tr>
            <th className="p-2">Row</th><th className="p-2">Line</th><th className="p-2 text-right">Gross</th><th className="p-2 text-right">Less</th><th className="p-2 text-right">Net</th><th className="p-2">Narration</th><th className="p-2">HUID</th><th className="p-2"></th>
          </tr></thead>
          <tbody>
            {sorted.map((r) => (
              <tr key={r.id} className={cn("border-t", r.id === editing && "bg-warning/20", r.pending && "opacity-70")}>
                <td className="num p-2 font-bold">{r.row_no ?? "…"}</td>
                <td className="p-2">{r.line_no} · {byNo.get(r.line_no)?.product_name ?? "?"}</td>
                <td className="num p-2 text-right">{fmt3(r.gross)}</td>
                <td className="num p-2 text-right">{fmt3(r.less)}</td>
                <td className="num p-2 text-right font-semibold">{fmt3(r.gross - r.less)}</td>
                <td className="p-2">{r.narration}</td>
                <td className="num p-2 font-semibold">{r.huids.join(", ")}</td>
                <td className="whitespace-nowrap p-2 text-right">
                  {!locked && <>
                    <Button size="sm" variant="ghost" aria-label={`Edit row ${r.row_no ?? ""}`} onClick={() => startEdit(r)}><Pencil className="h-4 w-4" /></Button>
                    <Button size="sm" variant="ghost" aria-label={`Delete row ${r.row_no ?? ""}`} onClick={() => del(r)}><Trash2 className="h-4 w-4" /></Button>
                  </>}
                </td>
              </tr>
            ))}
            {!rows.length && <tr><td colSpan={8} className="p-6 text-center text-muted-foreground">No rows yet. Type the first gross weight.</td></tr>}
          </tbody>
        </table>
      </div>

      {isMgr && !locked && <ManagerPanel snap={snap} refresh={refresh} />}
    </AppShell>
  );
}

/** Manager only: correct the lines, or add totals before handing the packet to staff. */
function ManagerPanel({ snap, refresh }: { snap: QuickSnap; refresh: () => Promise<void> }) {
  const { data: m } = useMasters();
  const [drafts, setDrafts] = useState<LineDraft[]>(() => snap.lines.map(lineToDraft));
  const [pieces, setPieces] = useState("");
  const [gross, setGross] = useState("");
  const [busy, setBusy] = useState(false);
  const saveLines = async () => {
    const p = linesPayload(drafts);
    if (!p.ok) return toast.error(p.message);
    setBusy(true);
    try {
      await rpc("quick_save_lines", { p_sublot: snap.sublot.id, p_lines: p.lines });
      rememberLines(snap.sublot.branch_id, drafts);
      toast.success("Lines saved"); await refresh();
    } catch (e) { toast.error(errMsg(e)); } finally { setBusy(false); }
  };
  const saveTotals = async () => {
    if (!(Number(pieces) >= 1) || !(Number(gross) > 0)) return toast.error("Enter pieces and gross weight");
    setBusy(true);
    try { await rpc("quick_set_totals", { p_sublot: snap.sublot.id, p_pieces: Number(pieces), p_gross: Number(gross) }); toast.success("Totals saved"); await refresh(); }
    catch (e) { toast.error(errMsg(e)); } finally { setBusy(false); }
  };
  return (
    <div className="mt-6 space-y-3">
      <details className="rounded-xl border-2 p-3">
        <summary className="cursor-pointer text-lg font-bold">Manager: edit lines</summary>
        {m ? <div className="mt-3 space-y-2">
          <LinesEditor lines={drafts} setLines={setDrafts} masters={m} branchId={snap.sublot.branch_id} />
          <Button className="h-12" disabled={busy} onClick={() => void saveLines()}>Save lines</Button>
          <p className="text-xs text-muted-foreground">Rows follow their line, so a corrected wastage or making applies to rows already entered. A line in use can't be removed.</p>
        </div> : <p>Loading…</p>}
      </details>
      {!snap.hasTotals && (
        <div className="rounded-xl border-2 p-3">
          <h3 className="font-bold">Manager: add packet totals</h3>
          <p className="text-sm text-muted-foreground">Needed before staff can send it. Once saved they can't be changed.</p>
          <div className="mt-2 flex flex-wrap items-end gap-2">
            <Input className="num h-12 w-28" inputMode="numeric" placeholder="Pieces" value={pieces} onChange={(e) => setPieces(e.target.value.replace(/\D/g, ""))} aria-label="Total pieces" />
            <Input className="num h-12 w-36" inputMode="decimal" placeholder="Gross g" value={gross} onChange={(e) => setGross(e.target.value.replace(",", "."))} aria-label="Total gross weight" />
            <Button className="h-12" disabled={busy} onClick={() => void saveTotals()}>Save totals</Button>
          </div>
        </div>
      )}
    </div>
  );
}
