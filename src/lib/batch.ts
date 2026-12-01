// Shared batch builder used by the manager export (browser) and the bot REST API (server).
/* eslint-disable @typescript-eslint/no-explicit-any */

export interface BotRow {
  // ERP tab order — the bot replays these in exactly this order
  gross_weight: number; less_weight: number; melting: number; wastage_pct: number; narration: string;
  pcs: number; making_value: number; making_type: string; purity_label: string; vendor_code: string; huids: string[];
  product_name: string; branch_name: string;
  // verification only — expected_ser_no is null until the bot reports the ERP number
  sequence: number; compcode: string; type: string; ic: string; expected_ser_no: number | null;
  tray_code: string; compartment_no: number; photo_filename: string | null; has_photo: boolean;
}

export async function loadBatch(client: any, sublotId: string) {
  const { data: sublot, error } = await client
    .from("sublots")
    .select("*, product_types(*), vendors(*), purities(*), lots(*, branches(*), vendors(*), purities(*))")
    .eq("id", sublotId)
    .single();
  if (error || !sublot) throw new Error("Sublot not found");
  const { data: items } = await client
    .from("items")
    .select("*, tray_sessions(tray_label), item_huids(position, removed_at, huid_pool(huid)), quick_lines(*, product_types(name), vendors(code), purities(purity_label))")
    .eq("sublot_id", sublotId)
    .is("deleted_at", null)
    .order("sequence", { ascending: true });
  const lot = sublot.lots;
  // pricing lives on the sublot; older sublots fall back to the lot
  const pick = (k: string) => sublot[k] ?? lot[k];
  const purity = sublot.purities ?? lot.purities;
  const vendor = sublot.vendors ?? lot.vendors;
  const rows: BotRow[] = (items ?? [])
    .filter((i: any) => i.sequence != null)
    .map((i: any) => {
      // Quick entry: every row carries its own line (product, vendor, purity, wastage, making)
      const ql = i.quick_lines;
      const price = (k: string) => (ql ? ql[k] : pick(k));
      return {
      gross_weight: Number(i.gross_weight),
      less_weight: Number(i.less_weight),
      melting: Number(price("melting")),
      wastage_pct: Number(price("wastage_pct")),
      narration: i.narration ?? "",
      pcs: i.pcs,
      making_value: Number(price("making_value")),
      making_type: price("making_type"),
      purity_label: (ql ? ql.purities : purity)?.purity_label ?? "",
      vendor_code: (ql ? ql.vendors : vendor)?.code ?? "",
      product_name: ql?.product_types?.name ?? sublot.product_types?.name ?? "",
      branch_name: lot.branches?.branch_name ?? "",
      huids: (i.item_huids ?? [])
        .filter((h: any) => !h.removed_at)
        .sort((a: any, b: any) => a.position - b.position)
        .map((h: any) => h.huid_pool.huid),
      sequence: i.sequence,
      compcode: i.compcode,
      type: i.type,
      ic: i.ic,
      expected_ser_no: i.ser_no,
      tray_code: i.tray_sessions?.tray_label ?? (ql ? "Q" : undefined),
      compartment_no: i.compartment_no,
      photo_filename: i.photo_filename ?? null,
      has_photo: !!i.photo_url,
    };
    });
  return { sublot, lot, items: items ?? [], rows };
}

/** Values for the configurable ERP-sheet mapping. */
export function fieldValue(field: string, row: BotRow, item: any): string | number | boolean | null {
  switch (field) {
    case "gross_weight": return row.gross_weight;
    case "less_weight": return row.less_weight;
    case "net_weight": return Number((row.gross_weight - row.less_weight).toFixed(3));
    case "narration": return row.narration;
    case "pcs": return row.pcs;
    case "purity_label": return row.purity_label;
    case "melting": return row.melting;
    case "making_value": return row.making_value;
    case "making_type": return row.making_type;
    case "wastage_pct": return row.wastage_pct;
    case "vendor_code": return row.vendor_code;
    case "huids": return row.huids.join(",");
    case "cat_a": return item.cat_a ?? "";
    case "cat_b": return item.cat_b ?? "";
    case "cat_c": return item.cat_c ?? "";
    case "stone_pcs": return item.stone_pcs ?? "";
    case "size": return item.size ?? "";
    case "photo_filename": return row.photo_filename ?? "";
    case "imgyesno": return row.has_photo ? "TRUE" : "FALSE";
    default: return null;
  }
}

/**
 * One distinct HUID set per tag. The bot refuses a bad batch too, but the
 * server never hands one out: a batch once reached the ERP with every item
 * under the same HUID and the lot had to be redone by hand.
 */
export function huidProblems(rows: BotRow[]): string[] {
  const seen = new Map<string, number>();
  const out: string[] = [];
  for (const r of rows) {
    const tag = `#${r.sequence} ${r.tray_code ?? ""}-${String(r.compartment_no).padStart(2, "0")}`;
    if (r.huids.length !== r.pcs) out.push(`${tag}: ${r.huids.length} HUID(s) for ${r.pcs} pcs`);
    if (new Set(r.huids).size !== r.huids.length) out.push(`${tag}: the same HUID twice on one tag`);
    for (const h of r.huids) {
      const first = seen.get(h);
      if (first == null) seen.set(h, r.sequence);
      else if (first !== r.sequence) out.push(`${tag}: ${h} is also on #${first}`);
    }
  }
  return out;
}
