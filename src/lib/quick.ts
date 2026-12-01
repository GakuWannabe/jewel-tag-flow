/* eslint-disable @typescript-eslint/no-explicit-any */
// Quick Entry: one screen per packet, one row per tag. Writes go through the same
// offline queue as the tray station, so a wifi drop never loses a row.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { db } from "./db";
import { enqueue, onFlushed, snapGet, snapSet, useSync, type Op } from "./offline";

export interface QuickLine {
  id: string; line_no: number; product_type_id: string; product_name: string; base_code: string;
  allowed_pcs: number[]; vendor_id: string | null; vendor_code: string; purity_id: string | null; purity_label: string;
  melting: number | null; wastage_pct: number; making_value: number; making_type: string; narration: string;
}
export interface QuickRow {
  id: string; row_no: number | null; line_no: number; gross: number; less: number; narration: string; huids: string[];
  pending?: boolean;
}
export interface QuickSnap {
  sublot: { id: string; status: string; lot_no: string; branch_id: string; branch_code: string };
  lines: QuickLine[];
  rows: QuickRow[];
  hasTotals: boolean;
  fetchedAt: number;
}

export const QUICK_EDITABLE = ["issued", "loading", "weighing"];
export const MAKING_TYPES = [
  { v: "per_gram", label: "₹/g" },
  { v: "percentage", label: "%" },
  { v: "per_piece", label: "₹/pc" },
] as const;
export const makingShort = (t: string) => MAKING_TYPES.find((m) => m.v === t)?.label ?? t;

/** "MANGALSUTRA · V12 · 916 · W 14% · 350 ₹/g" */
export function lineSummary(l: Pick<QuickLine, "product_name" | "vendor_code" | "purity_label" | "wastage_pct" | "making_value" | "making_type">): string {
  return [l.product_name, l.vendor_code || "no vendor", l.purity_label, `W ${Number(l.wastage_pct)}%`, `${Number(l.making_value)} ${makingShort(l.making_type)}`].join(" · ");
}

/* ---------------- keyboard rules (pure, tested) ---------------- */

/** What an Enter in the HUID box does, given the product's allowed HUIDs per tag. */
export function huidEnter(allowed: number[], have: string[], typed: string, taken: Set<string>):
  | { kind: "add"; huids: string[]; save: boolean }
  | { kind: "save" }
  | { kind: "error"; message: string } {
  const max = Math.max(...allowed);
  const h = typed.trim().toUpperCase();
  if (!h) {
    if (allowed.includes(have.length)) return { kind: "save" };
    return { kind: "error", message: have.length ? `This product needs ${allowed.join(" or ")} HUIDs per tag` : "Type the HUID" };
  }
  if (!/^[A-Z0-9]{6}$/.test(h)) return { kind: "error", message: `${h} is not 6 letters/digits` };
  if (have.includes(h)) return { kind: "error", message: `${h} is already on this tag` };
  if (taken.has(h)) return { kind: "error", message: `${h} is already on another row` };
  if (have.length >= max) return { kind: "error", message: `Only ${max} HUID${max === 1 ? "" : "s"} per tag` };
  const huids = [...have, h];
  return { kind: "add", huids, save: huids.length === max };
}

/** Alt+1 … Alt+9 picks a line (works while typing in any box). */
export function lineKey(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; key: string; code?: string }): number | null {
  if (!e.altKey || e.ctrlKey || e.metaKey) return null;
  const m = /^Digit([1-9])$/.exec(e.code ?? "") ?? /^([1-9])$/.exec(e.key);
  return m ? Number(m[1]) : null;
}

/** Weight box: up to 3 decimals, comma accepted as a decimal point. */
export function cleanWeight(raw: string): string | null {
  const x = raw.replace(",", ".");
  return x === "" || /^\d{0,6}(\.\d{0,3})?$/.test(x) ? x : null;
}

/* ---------------- offline overlay ---------------- */

export function applyQuickOp(snap: QuickSnap, op: Op): QuickSnap {
  const a = op.args as any;
  if (a.p_sublot && a.p_sublot !== snap.sublot.id) return snap;
  switch (op.fn) {
    case "quick_save_item": {
      const row: QuickRow = { id: a.p_item, row_no: null, line_no: a.p_line, gross: a.p_gross, less: a.p_less ?? 0, narration: a.p_narration ?? "", huids: a.p_huids, pending: true };
      const ex = snap.rows.find((r) => r.id === a.p_item);
      return { ...snap, rows: ex ? snap.rows.map((r) => (r.id === a.p_item ? { ...row, row_no: ex.row_no } : r)) : [...snap.rows, row] };
    }
    case "quick_delete_item":
      return { ...snap, rows: snap.rows.filter((r) => r.id !== a.p_item) };
    default:
      return snap;
  }
}

/* ---------------- data ---------------- */

async function fetchQuick(sublotId: string): Promise<QuickSnap> {
  const { data: s, error } = await db.from("sublots")
    .select("id,status,lot_type, lots(lot_no, branch_id, branches(branch_code))").eq("id", sublotId).single();
  if (error) throw new Error(error.message);
  if (s.lot_type !== "quick") throw new Error("This is not a quick entry packet");
  const [lines, items, totals] = await Promise.all([
    db.from("quick_lines").select("*, product_types(name,base_code,allowed_pcs,default_pcs), vendors(code), purities(purity_label)").eq("sublot_id", sublotId).order("line_no"),
    db.from("items").select("id,compartment_no,quick_line_id,gross_weight,less_weight,narration, item_huids(position,removed_at, huid_pool(huid))")
      .eq("sublot_id", sublotId).is("deleted_at", null).order("compartment_no"),
    db.rpc("quick_has_totals", { p_sublot: sublotId }),
  ]);
  const ls: QuickLine[] = (lines.data ?? []).map((l: any) => ({
    id: l.id, line_no: l.line_no, product_type_id: l.product_type_id, product_name: l.product_types?.name ?? "?", base_code: l.product_types?.base_code ?? "",
    allowed_pcs: l.product_types?.allowed_pcs?.length ? l.product_types.allowed_pcs : [l.product_types?.default_pcs ?? 1],
    vendor_id: l.vendor_id, vendor_code: l.vendors?.code ?? "", purity_id: l.purity_id, purity_label: l.purities?.purity_label ?? "",
    melting: l.melting, wastage_pct: Number(l.wastage_pct), making_value: Number(l.making_value), making_type: l.making_type, narration: l.narration ?? "",
  }));
  const lineNo = new Map(ls.map((l) => [l.id, l.line_no]));
  return {
    sublot: { id: s.id, status: s.status, lot_no: s.lots?.lot_no ?? "", branch_id: s.lots?.branch_id, branch_code: s.lots?.branches?.branch_code ?? "" },
    lines: ls,
    rows: (items.data ?? []).map((i: any) => ({
      id: i.id, row_no: i.compartment_no, line_no: lineNo.get(i.quick_line_id) ?? 0, gross: Number(i.gross_weight), less: Number(i.less_weight),
      narration: i.narration ?? "",
      huids: (i.item_huids ?? []).filter((h: any) => !h.removed_at).sort((x: any, y: any) => x.position - y.position).map((h: any) => h.huid_pool.huid),
    })),
    hasTotals: !!totals.data,
    fetchedAt: Date.now(),
  };
}

export function useQuickPacket(sublotId: string) {
  const [base, setBase] = useState<QuickSnap | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { queue } = useSync();
  const key = `quick-${sublotId}`;

  const refresh = useCallback(async () => {
    try {
      const fresh = await fetchQuick(sublotId);
      setBase(fresh); setError(null);
      await snapSet(key, fresh);
    } catch (e) {
      const cached = await snapGet<QuickSnap>(key);
      if (cached) setBase((b) => b ?? cached);
      else setError((e as Error).message);
    }
  }, [sublotId, key]);

  useEffect(() => {
    snapGet<QuickSnap>(key).then((c) => { if (c) setBase((b) => b ?? c); });
    void refresh();
    return onFlushed(() => void refresh());
  }, [key, refresh]);

  // another person entering rows on the same packet shows up here
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const kick = () => { if (timer.current) clearTimeout(timer.current); timer.current = setTimeout(() => void refresh(), 400); };
    const ch = db.channel(`quick-${sublotId}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "items", filter: `sublot_id=eq.${sublotId}` }, kick)
      .on("postgres_changes", { event: "*", schema: "public", table: "quick_lines", filter: `sublot_id=eq.${sublotId}` }, kick)
      .on("postgres_changes", { event: "*", schema: "public", table: "sublots", filter: `id=eq.${sublotId}` }, kick)
      .subscribe();
    return () => { if (timer.current) clearTimeout(timer.current); void db.removeChannel(ch); };
  }, [sublotId, refresh]);

  const pending = useMemo(() => queue.filter((op) => op.sublotId === sublotId), [queue, sublotId]);
  const snap = useMemo(() => (base ? pending.reduce(applyQuickOp, base) : null), [base, pending]);
  const run = useCallback(
    (fn: string, args: Record<string, unknown>, label: string, itemId?: string) => enqueue({ fn, args, label, sublotId, itemId }),
    [sublotId],
  );
  return { snap, error, refresh, run, pendingCount: pending.length };
}

/* ---------------- remembered lines (per branch) ---------------- */

export interface LineDraft {
  line_no: number; product_type_id: string; vendor_id: string; purity_id: string;
  wastage_pct: string; making_value: string; making_type: string; narration: string;
}
export const emptyLine = (n: number, from?: Partial<LineDraft>): LineDraft => ({
  line_no: n, product_type_id: "", vendor_id: from?.vendor_id ?? "", purity_id: from?.purity_id ?? "",
  wastage_pct: "", making_value: "", making_type: from?.making_type ?? "per_gram", narration: "",
});
const LINES_KEY = (branchId: string) => `quick-lines-${branchId}`;
export function rememberLines(branchId: string, lines: LineDraft[]) {
  try { localStorage.setItem(LINES_KEY(branchId), JSON.stringify(lines)); localStorage.setItem("quick-branch", branchId); } catch { /* private mode */ }
}
export function recallLines(branchId: string): LineDraft[] | null {
  try { const v = localStorage.getItem(LINES_KEY(branchId)); return v ? (JSON.parse(v) as LineDraft[]) : null; } catch { return null; }
}
export function recallBranch(): string | null {
  try { return localStorage.getItem("quick-branch"); } catch { return null; }
}

/** Lines as the RPCs take them; also checks what the database would refuse, with friendlier words. */
export function linesPayload(lines: LineDraft[]): { ok: true; lines: Record<string, unknown>[] } | { ok: false; message: string } {
  if (!lines.length) return { ok: false, message: "Add at least one line" };
  for (const l of lines) {
    if (!l.product_type_id) return { ok: false, message: `Line ${l.line_no}: choose the product` };
    if (!l.purity_id) return { ok: false, message: `Line ${l.line_no}: choose the purity` };
    for (const [k, label] of [["wastage_pct", "wastage"], ["making_value", "making"]] as const)
      if (l[k] !== "" && !(Number(l[k]) >= 0)) return { ok: false, message: `Line ${l.line_no}: ${label} must be a number` };
  }
  return {
    ok: true,
    lines: lines.map((l) => ({
      line_no: l.line_no, product_type_id: l.product_type_id, vendor_id: l.vendor_id || null, purity_id: l.purity_id,
      wastage_pct: l.wastage_pct === "" ? 0 : Number(l.wastage_pct), making_value: l.making_value === "" ? 0 : Number(l.making_value),
      making_type: l.making_type, narration: l.narration.trim().toUpperCase(),
    })),
  };
}

export const lineToDraft = (l: QuickLine): LineDraft => ({
  line_no: l.line_no, product_type_id: l.product_type_id, vendor_id: l.vendor_id ?? "", purity_id: l.purity_id ?? "",
  wastage_pct: String(l.wastage_pct), making_value: String(l.making_value), making_type: l.making_type, narration: l.narration,
});
