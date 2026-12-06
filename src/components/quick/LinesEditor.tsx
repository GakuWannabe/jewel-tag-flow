/* eslint-disable @typescript-eslint/no-explicit-any */
import { Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SearchPick } from "@/components/SearchPick";
import { MAKING_TYPES, emptyLine, type LineDraft } from "@/lib/quick";

const sel = "h-11 w-full rounded-md border-2 bg-background px-2 text-base focus:border-ring";

/**
 * The manager's paper slip, one line per product: what it is, who supplied it, and
 * the charges. Staff pick a line with Alt+number and never type pricing.
 */
export function LinesEditor({ lines, setLines, masters, branchId, locked }: {
  lines: LineDraft[];
  setLines: (l: LineDraft[]) => void;
  masters: { vendors: any[]; purities: any[]; productTypes: any[] };
  branchId: string;
  locked?: boolean;
}) {
  const products = masters.productTypes.filter((p: any) => p.branch_id === branchId);
  const set = (i: number, patch: Partial<LineDraft>) => setLines(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const add = () => {
    const free = [1, 2, 3, 4, 5, 6, 7, 8, 9].find((n) => !lines.some((l) => l.line_no === n));
    if (free) setLines([...lines, emptyLine(free, lines[lines.length - 1])]);
  };
  return (
    <div className="space-y-2">
      {lines.map((l, i) => (
        <div key={l.line_no} className="grid grid-cols-2 gap-2 rounded-xl border-2 bg-card p-3 sm:grid-cols-[3rem_2fr_1.5fr_1fr_5rem_6rem_5rem_1.5fr_auto] sm:items-end">
          <div className="col-span-2 flex items-center gap-2 sm:col-span-1">
            <span className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary text-lg font-extrabold text-primary-foreground" title={`Alt+${l.line_no}`}>{l.line_no}</span>
          </div>
          <label className="col-span-2 sm:col-span-1"><span className="text-xs font-bold uppercase text-muted-foreground">Product</span>
            <SearchPick value={l.product_type_id} onChange={(v) => set(i, { product_type_id: v })} disabled={locked} placeholder="Choose product…" ariaLabel={`Line ${l.line_no} product`}
              options={products.map((p: any) => ({ v: p.id, label: `${p.name} (${p.base_code})`, search: `${p.base_code} ${p.name}` }))} />
          </label>
          <label><span className="text-xs font-bold uppercase text-muted-foreground">Vendor</span>
            <SearchPick value={l.vendor_id} onChange={(v) => set(i, { vendor_id: v })} disabled={locked} placeholder="Choose vendor…" ariaLabel={`Line ${l.line_no} vendor`}
              options={[{ v: "", label: "None", search: "none" }, ...masters.vendors.map((v: any) => ({ v: v.id, label: `${v.code} · ${v.name}`, search: `${v.code} ${v.name}` }))]} />
          </label>
          <label><span className="text-xs font-bold uppercase text-muted-foreground">Purity</span>
            <select className={sel} disabled={locked} value={l.purity_id} onChange={(e) => set(i, { purity_id: e.target.value })} aria-label={`Line ${l.line_no} purity`}>
              <option value="">Choose…</option>
              {masters.purities.map((p: any) => <option key={p.id} value={p.id}>{p.purity_label}</option>)}
            </select>
          </label>
          <label><span className="text-xs font-bold uppercase text-muted-foreground">Wastage %</span>
            <Input className="num h-11" inputMode="decimal" disabled={locked} value={l.wastage_pct} placeholder="0" onChange={(e) => set(i, { wastage_pct: e.target.value })} aria-label={`Line ${l.line_no} wastage`} />
          </label>
          <label><span className="text-xs font-bold uppercase text-muted-foreground">Making</span>
            <Input className="num h-11" inputMode="decimal" disabled={locked} value={l.making_value} placeholder="0" onChange={(e) => set(i, { making_value: e.target.value })} aria-label={`Line ${l.line_no} making`} />
          </label>
          <label><span className="text-xs font-bold uppercase text-muted-foreground">Per</span>
            <select className={sel} disabled={locked} value={l.making_type} onChange={(e) => set(i, { making_type: e.target.value })} aria-label={`Line ${l.line_no} making type`}>
              {MAKING_TYPES.map((m) => <option key={m.v} value={m.v}>{m.label}</option>)}
            </select>
          </label>
          <label className="col-span-2 sm:col-span-1"><span className="text-xs font-bold uppercase text-muted-foreground">Narration</span>
            <Input className="h-11 uppercase" disabled={locked} value={l.narration} placeholder="optional" onChange={(e) => set(i, { narration: e.target.value.toUpperCase() })} aria-label={`Line ${l.line_no} narration`} />
          </label>
          {!locked && lines.length > 1 && (
            <Button type="button" variant="ghost" className="h-11" aria-label={`Remove line ${l.line_no}`} onClick={() => setLines(lines.filter((_, j) => j !== i))}><X className="h-5 w-5" /></Button>
          )}
        </div>
      ))}
      {!locked && lines.length < 9 && (
        <Button type="button" variant="outline" className="h-11" onClick={add}><Plus className="mr-1 h-4 w-4" />Add line {lines.length + 1}</Button>
      )}
    </div>
  );
}
