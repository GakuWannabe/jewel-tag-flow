/* eslint-disable @typescript-eslint/no-explicit-any */
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { ChevronRight, Plus } from "lucide-react";
import { AppShell, StatusBadge } from "@/components/AppShell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAuth } from "@/lib/auth";
import { db, rpc, errMsg } from "@/lib/db";
import { snapGet, snapSet } from "@/lib/offline";
import { useMasters } from "../manager/lots.index";
import { LinesEditor } from "@/components/quick/LinesEditor";
import { emptyLine, linesPayload, recallBranch, recallLines, rememberLines, type LineDraft } from "@/lib/quick";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/_authenticated/quick/")({
  head: () => ({ meta: [{ title: "Quick entry — Tagging Line" }, { name: "description", content: "Enter a small or mixed packet on one screen." }] }),
  component: QuickHome,
});

function QuickHome() {
  const { has } = useAuth();
  const isMgr = has("manager");
  const [creating, setCreating] = useState(false);
  const [cached, setCached] = useState<any[] | null>(null);
  useEffect(() => { void snapGet<any[]>("quick-index").then((c) => c && setCached(c)); }, []);
  const { data } = useQuery({
    queryKey: ["quick-index"],
    queryFn: async () => {
      const { data: s } = await db.from("sublots")
        .select("id,status,created_at, lots(lot_no, branches(branch_code)), quick_lines(line_no, product_types(name)), items(count)")
        .eq("lot_type", "quick").in("status", ["issued", "loading", "weighing", "halted"]).is("deleted_at", null)
        .order("created_at", { ascending: false });
      await snapSet("quick-index", s ?? []);
      return s ?? [];
    },
  });
  const list = data ?? cached ?? [];
  return (
    <AppShell title="Quick entry" back="/app">
      {isMgr && (creating ? <NewPacket onCancel={() => setCreating(false)} /> : (
        <Button className="mb-4 h-16 w-full text-xl font-bold" autoFocus onClick={() => setCreating(true)}><Plus className="mr-2 h-6 w-6" />New packet</Button>
      ))}
      <h2 className="mb-2 text-lg font-bold">Open packets</h2>
      {list.length === 0 && <p className="rounded-xl border-2 border-dashed p-6 text-center text-muted-foreground">{isMgr ? "None open. Start one with New packet." : "No packets yet. The manager starts a packet; it appears here."}</p>}
      <div className="space-y-2">
        {list.map((s: any, i: number) => {
          const names = [...new Set((s.quick_lines ?? []).sort((a: any, b: any) => a.line_no - b.line_no).map((l: any) => l.product_types?.name))].join(", ");
          return (
            <Link key={s.id} to="/quick/$sublotId" params={{ sublotId: s.id }} autoFocus={!isMgr && i === 0}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border-2 bg-card p-4 hover:border-primary focus:border-ring focus:outline-none">
              <span className="num text-xl font-extrabold">{s.lots?.branches?.branch_code} · {s.lots?.lot_no}</span>
              <span className="font-semibold">{names}</span>
              <StatusBadge status={s.status} />
              <span className="num text-sm text-muted-foreground">{s.items?.[0]?.count ?? 0} rows</span>
              <ChevronRight className="ml-auto h-5 w-5" />
            </Link>
          );
        })}
      </div>
    </AppShell>
  );
}

/** Manager: lines (the paper slip) + optional totals -> packet created in one call. */
function NewPacket({ onCancel }: { onCancel: () => void }) {
  const nav = useNavigate();
  const { data: m } = useMasters();
  const [branchId, setBranchId] = useState<string>("");
  const [lines, setLines] = useState<LineDraft[]>([emptyLine(1)]);
  const [pieces, setPieces] = useState("");
  const [gross, setGross] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!m || branchId) return;
    const b = recallBranch();
    setBranchId(m.branches.some((x: any) => x.id === b) ? (b as string) : m.branches[0]?.id ?? "");
  }, [m, branchId]);
  useEffect(() => {
    if (!branchId) return;
    // yesterday's slip is usually today's slip: start from the last lines used for this branch
    const last = recallLines(branchId);
    setLines(last?.length ? last : [emptyLine(1)]);
  }, [branchId]);

  if (!m) return <p className="mb-4">Loading…</p>;
  const create = async () => {
    const p = linesPayload(lines);
    if (!p.ok) return toast.error(p.message);
    const hasP = pieces.trim() !== "", hasG = gross.trim() !== "";
    if (hasP !== hasG) return toast.error("Enter both pieces and gross weight, or leave both empty");
    if (hasP && (!(Number(pieces) >= 1) || !(Number(gross) > 0))) return toast.error("Pieces and gross weight must be numbers");
    setBusy(true);
    try {
      const id = await rpc<string>("create_quick_packet", {
        p_branch: branchId, p_lines: p.lines, p_pieces: hasP ? Number(pieces) : null, p_gross: hasG ? Number(gross) : null,
      });
      rememberLines(branchId, lines);
      void nav({ to: "/quick/$sublotId", params: { sublotId: id } });
    } catch (e) { toast.error(errMsg(e)); } finally { setBusy(false); }
  };
  return (
    <form className="mb-6 space-y-4 rounded-2xl border-2 border-primary/40 bg-card p-4" onSubmit={(e) => { e.preventDefault(); void create(); }}
      onKeyDown={(e) => {
        // Enter walks to the next box; only the last box (gross) or the button creates the packet
        if (e.key !== "Enter") return;
        const t = e.target as HTMLElement;
        if (t.tagName === "BUTTON" || t.getAttribute("aria-label") === "Total gross weight") return;
        e.preventDefault();
        const els = [...e.currentTarget.querySelectorAll<HTMLElement>("input,select,button[role=combobox],button[type=submit]")].filter((x) => !(x as HTMLInputElement).disabled);
        els[els.indexOf(t) + 1]?.focus();
      }}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-bold">Branch</span>
        {m.branches.map((b: any) => (
          <button key={b.id} type="button" onClick={() => setBranchId(b.id)}
            className={cn("h-11 rounded-lg border-2 px-4 font-bold", branchId === b.id ? "border-primary bg-primary text-primary-foreground" : "bg-background")}>
            {b.branch_code} · {b.branch_name}
          </button>
        ))}
      </div>
      <div>
        <h3 className="mb-1 font-bold">Lines <span className="font-normal text-muted-foreground">— one per product. Staff press Alt+number to switch.</span></h3>
        {branchId && <LinesEditor lines={lines} setLines={setLines} masters={m} branchId={branchId} />}
      </div>
      <div className="rounded-xl bg-muted/50 p-3">
        <h3 className="font-bold">Packet totals <span className="font-normal text-muted-foreground">— weigh the pieces together, out of the packet paper</span></h3>
        <div className="mt-2 flex flex-wrap items-end gap-3">
          <label><span className="text-xs font-bold uppercase text-muted-foreground">Pieces</span>
            <Input className="num h-12 w-28 text-xl" inputMode="numeric" value={pieces} onChange={(e) => setPieces(e.target.value.replace(/\D/g, ""))} aria-label="Total pieces" /></label>
          <label><span className="text-xs font-bold uppercase text-muted-foreground">Gross g</span>
            <Input className="num h-12 w-36 text-xl" inputMode="decimal" value={gross} onChange={(e) => setGross(e.target.value.replace(",", "."))} aria-label="Total gross weight" /></label>
        </div>
        <p className="mt-2 text-sm text-muted-foreground">
          Staff never see these. Leave both empty only if you are entering the packet yourself: there is then no count check,
          only a manager can send it, and that is recorded.
        </p>
      </div>
      <div className="flex gap-2">
        <Button type="submit" className="h-14 flex-1 text-lg font-bold" disabled={busy || !branchId}>Create and start entering ⏎</Button>
        <Button type="button" variant="outline" className="h-14" onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}
