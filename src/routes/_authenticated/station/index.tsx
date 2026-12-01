import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { AppShell, StatusBadge } from "@/components/AppShell";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { db, rpc, errMsg } from "@/lib/db";
import { snapGet, snapSet, useSync } from "@/lib/offline";
import { Pencil } from "lucide-react";

export const Route = createFileRoute("/_authenticated/station/")({
  head: () => ({ meta: [{ title: "Tray station — Tagging Line" }, { name: "description", content: "Pick the packet and tray." }, { property: "og:title", content: "Tray station — Tagging Line" }, { property: "og:description", content: "Choose trays for jewellery packet work." }, { property: "og:type", content: "website" }, { name: "twitter:card", content: "summary" }] }),
  validateSearch: (s: Record<string, unknown>): { sublot?: string } => (typeof s.sublot === "string" ? { sublot: s.sublot } : {}),
  component: StationPick,
});

/** Size chips: sizes already used in this lot (most recent first), then the two common trays. */
export function trayChips(used: { rows: number; columns: number }[]): { rows: number; columns: number }[] {
  const out: { rows: number; columns: number }[] = [];
  for (const t of [...used, { rows: 6, columns: 3 }, { rows: 4, columns: 3 }])
    if (!out.some((o) => o.rows === t.rows && o.columns === t.columns)) out.push({ rows: t.rows, columns: t.columns });
  return out;
}

function Stepper({ label, value, set }: { label: string; value: number; set: (n: number) => void }) {
  return (
    <div className="flex items-center gap-2">
      <span className="w-20 font-bold">{label}</span>
      <Button variant="outline" className="h-12 w-12 text-2xl" disabled={value <= 1} onClick={() => set(value - 1)}>−</Button>
      <span className="num w-10 text-center text-2xl font-extrabold">{value}</span>
      <Button variant="outline" className="h-12 w-12 text-2xl" disabled={value >= 20} onClick={() => set(value + 1)}>+</Button>
    </div>
  );
}

const EDITABLE = ["issued", "loading", "weighing"];
const byLabel = (a: any, b: any) => a.tray_label.length - b.tray_label.length || a.tray_label.localeCompare(b.tray_label);

function StationPick() {
  const nav = useNavigate();
  const { sublot: preselect } = Route.useSearch();
  const { status: sync } = useSync();
  const online = sync !== "offline";
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [custom, setCustom] = useState<{ rows: number; columns: number } | null>(null);
  const [editing, setEditing] = useState<{ id: string; rows: number; columns: number } | null>(null);
  const [cached, setCached] = useState<any>(null);
  useEffect(() => { snapGet("station-index").then(setCached); }, []);

  const { data, refetch } = useQuery({
    queryKey: ["station-index"],
    queryFn: async () => {
      const s = await db.from("sublots").select("id,sublot_no,status,lot_type,lot_id, lots(lot_no), product_types(base_code,name)").neq("lot_type", "quick").in("status", ["issued", "loading", "weighing", "halted"]).is("deleted_at", null);
      const v = { sublots: s.data ?? [] };
      await snapSet("station-index", v);
      return v;
    },
  });
  const d = data ?? cached;
  useEffect(() => {
    if (preselect && !picked && d?.sublots) { const s = d.sublots.find((x: any) => x.id === preselect); if (s) setPicked(s); }
  }, [preselect, d, picked]);
  const list = (d?.sublots ?? []).filter((s: any) => !q || s.lots.lot_no.toUpperCase().includes(q.toUpperCase()));

  // Trays of the picked sublot + every size used in the lot, with the staff's own progress counts only.
  const trays = useQuery({
    queryKey: ["station-trays", picked?.id],
    enabled: !!picked,
    staleTime: 0, // counts change at the station; always fresh when coming back here
    queryFn: async () => {
      // flaky wifi: fall back to the last list this device saw
      const key = `station-trays-${picked.id}`;
      try {
        const v = await loadTrays();
        await snapSet(key, v);
        return v;
      } catch (e) {
        const c = await snapGet<Awaited<ReturnType<typeof loadTrays>>>(key);
        if (c) return c;
        throw e;
      }
    },
  });
  async function loadTrays() {
    const [ts, lotTs, items, huids] = await Promise.all([
      db.from("tray_sessions").select("id,tray_label,rows,columns,status").eq("sublot_id", picked.id).is("removed_at", null).neq("status", "cleared"),
      db.from("tray_sessions").select("rows,columns,opened_at").eq("lot_id", picked.lot_id).is("removed_at", null).order("opened_at", { ascending: false }),
      db.from("items").select("id,tray_session_id,gross_weight,pcs").eq("sublot_id", picked.id).is("deleted_at", null),
      db.from("item_huids").select("item_id,items!inner(sublot_id)").eq("items.sublot_id", picked.id).is("removed_at", null),
    ]);
    for (const r of [ts, lotTs, items, huids]) if (r.error) throw r.error;
    const hc = new Map<string, number>();
    for (const h of huids.data ?? []) hc.set(h.item_id, (hc.get(h.item_id) ?? 0) + 1);
    const rows = (ts.data ?? []).sort(byLabel).map((t: any) => {
      const its = (items.data ?? []).filter((i: any) => i.tray_session_id === t.id);
      return { ...t, loaded: its.length, weighed: its.filter((i: any) => i.gross_weight != null).length, matched: its.filter((i: any) => (hc.get(i.id) ?? 0) === i.pcs).length };
    });
    return { trays: rows, chips: trayChips(lotTs.data ?? []) };
  }
  const editable = !!picked && EDITABLE.includes(picked.status);
  // keyboard: land on the first unfinished tray (Enter opens it), or on the first size chip (Enter adds a tray)
  const firstTrayRef = useRef<HTMLButtonElement>(null);
  const firstChipRef = useRef<HTMLButtonElement>(null);
  const focusTrayId = (trays.data?.trays ?? []).find((t: any) => t.loaded === 0 || t.weighed < t.loaded || t.matched < t.loaded)?.id ?? trays.data?.trays?.[0]?.id;
  useEffect(() => {
    if (!picked || !trays.data || editing || custom) return;
    (firstTrayRef.current ?? firstChipRef.current)?.focus();
  }, [picked, trays.data, editing, custom]);

  const open = (t: any) => void nav({ to: "/station/$sessionId", params: { sessionId: t.id }, search: { step: t.weighed > 0 ? "weigh" : "load" } });
  const add = async (rows: number, columns: number) => {
    if (busy || !editable) return;
    setBusy(true);
    try {
      const id = await rpc<string>("add_tray", { p_sublot: picked.id, p_rows: rows, p_columns: columns });
      void nav({ to: "/station/$sessionId", params: { sessionId: id }, search: { step: "load" } });
    } catch (e) { toast.error(errMsg(e)); } finally { setBusy(false); }
  };
  const saveSize = async () => {
    if (!editing || busy) return;
    setBusy(true);
    try { await rpc("resize_tray", { p_session: editing.id, p_rows: editing.rows, p_columns: editing.columns }); setEditing(null); await trays.refetch(); }
    catch (e) { toast.error(errMsg(e)); } finally { setBusy(false); }
  };
  const removeTray = async (t: any) => {
    if (busy || !confirm(`Remove empty tray ${t.tray_label}?`)) return;
    setBusy(true);
    try { await rpc("remove_tray", { p_session: t.id }); setEditing(null); await trays.refetch(); }
    catch (e) { toast.error(errMsg(e)); } finally { setBusy(false); }
  };

  const closeSublot = async (s: any) => {
    if (!confirm(`Close sublot ${s.lots.lot_no} #${s.sublot_no}? All trays must be weighed.`)) return;
    try {
      const pass = await rpc<boolean>("close_sublot", { p_sublot: s.id });
      if (pass) toast.success("Check passed — sent to the photographer and the tagging bot");
      else toast.error("Check failed — call manager.", { duration: 20000 });
      refetch(); setPicked(null);
    } catch (e) { toast.error(errMsg(e)); }
  };

  return (
    <AppShell title={picked ? `${picked.lots.lot_no} · #${picked.sublot_no}` : "Tray station"} back="/app">
      {!picked ? (
        <div className="space-y-3">
          <Input autoFocus className="num h-16 text-2xl uppercase" placeholder="Lot number on packet ⏎" value={q} enterKeyHint="go" onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && list.length) { e.preventDefault(); setPicked(list[0]); } }} />
          {list.map((s: any) => (
            <button key={s.id} onClick={() => setPicked(s)} className="flex w-full items-center gap-3 rounded-xl border-2 bg-card p-4 text-left active:bg-accent">
              <span className="num text-2xl font-bold">{s.lots.lot_no}</span>
              <span className="text-lg">#{s.sublot_no} · {s.product_types.base_code}</span>
              <span className="ml-auto"><StatusBadge status={s.status} /></span>
            </button>
          ))}
          {list.length === 0 && <p className="text-muted-foreground">No sublots issued for tagging.</p>}
        </div>
      ) : picked.status === "halted" ? (
        <div className="rounded-xl bg-destructive p-8 text-center text-2xl font-bold text-destructive-foreground">
          Reconciliation failed — call manager.
          <div className="mt-4"><Button variant="secondary" onClick={() => setPicked(null)}>Back</Button></div>
        </div>
      ) : (
        <div className="space-y-4">
          <section className="space-y-3">
            <h2 className="text-xl font-extrabold">Trays</h2>
            {trays.isError && <p className="text-destructive">Tray list unavailable — check the connection.</p>}
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
              {(trays.data?.trays ?? []).map((t: any) => (
                <div key={t.id} className="rounded-xl border-4 border-primary bg-card">
                  {editing?.id === t.id ? (
                    <div className="space-y-2 p-3">
                      <div className="text-3xl font-extrabold">{t.tray_label}</div>
                      <Stepper label="Rows" value={editing?.rows ?? 1} set={(n) => setEditing((e) => e && { ...e, rows: n })} />
                      <Stepper label="Columns" value={editing?.columns ?? 1} set={(n) => setEditing((e) => e && { ...e, columns: n })} />
                      <div className="flex gap-2">
                        <Button variant="outline" className="h-12 flex-1" onClick={() => setEditing(null)}>Cancel</Button>
                        <Button className="h-12 flex-1" disabled={busy || !online} onClick={() => void saveSize()}>Save</Button>
                      </div>
                      {t.loaded === 0 && <Button variant="destructive" className="h-12 w-full" disabled={busy || !online} onClick={() => void removeTray(t)}>Remove tray</Button>}
                    </div>
                  ) : (
                    <div className="flex">
                      <button ref={t.id === focusTrayId ? firstTrayRef : undefined} className="flex-1 p-3 text-left focus:outline-none focus-visible:ring-4 focus-visible:ring-ring active:bg-accent" onClick={() => open(t)}>
                        <div className="flex items-baseline gap-2"><span className="text-5xl font-extrabold">{t.tray_label}</span><span className="num text-lg text-muted-foreground">{t.rows}×{t.columns}</span></div>
                        <div className="num text-sm">{t.loaded} loaded · {t.weighed} weighed · {t.matched} HUIDs</div>
                      </button>
                      {editable && <button aria-label={`Edit tray ${t.tray_label}`} className="p-3 active:bg-accent" onClick={() => setEditing({ id: t.id, rows: t.rows, columns: t.columns })}><Pencil className="h-6 w-6" /></button>}
                    </div>
                  )}
                </div>
              ))}
            </div>
            {trays.data && trays.data.trays.length === 0 && <p className="text-muted-foreground">No trays yet — add the first one below.</p>}
          </section>

          {editable ? (
            <section className="space-y-3 rounded-xl border-2 bg-card p-4">
              <h2 className="text-xl font-extrabold">Add tray{!online && <span className="ml-2 text-base font-semibold text-destructive">Needs internet</span>}</h2>
              <div className="flex flex-wrap gap-2">
                {(trays.data?.chips ?? trayChips([])).map((c, i) => (
                  <Button ref={i === 0 ? firstChipRef : undefined} key={`${c.rows}x${c.columns}`} className="num h-16 min-w-24 text-2xl font-extrabold" disabled={busy || !online} onClick={() => void add(c.rows, c.columns)}>
                    + {c.rows}×{c.columns}
                  </Button>
                ))}
                <Button variant="outline" className="h-16 text-lg" disabled={busy || !online} onClick={() => setCustom(custom ? null : { rows: 5, columns: 4 })}>Custom…</Button>
              </div>
              {custom && (
                <div className="space-y-2 rounded-lg border-2 p-3">
                  <Stepper label="Rows" value={custom.rows} set={(n) => setCustom((c) => c && { ...c, rows: n })} />
                  <Stepper label="Columns" value={custom.columns} set={(n) => setCustom((c) => c && { ...c, columns: n })} />
                  <Button className="h-14 w-full text-lg" disabled={busy || !online} onClick={() => void add(custom.rows, custom.columns)}>Add {custom.rows}×{custom.columns} tray</Button>
                </div>
              )}
              <p className="text-sm text-muted-foreground">The letter is given automatically. Write it on the front edge of the tray. Compartment 1 is top-left with the letter facing you.</p>
            </section>
          ) : (
            <p className="rounded-lg bg-muted p-3 font-semibold">Trays are locked — this sublot has left the adding department.</p>
          )}

          <div className="flex gap-2">
            <Button variant="outline" className="h-14 flex-1" onClick={() => { setPicked(null); setEditing(null); setCustom(null); }}>Change packet</Button>
            <Button className="h-14 flex-1" onClick={() => closeSublot(picked)}>Close sublot</Button>
          </div>
        </div>
      )}
    </AppShell>
  );
}
