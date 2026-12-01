/* eslint-disable @typescript-eslint/no-explicit-any */
import { createFileRoute } from "@tanstack/react-router";
import { cors, preflight } from "@/lib/cors.server";
import { botGuard, json } from "@/lib/bot-auth.server";

/** A quick-entry packet mixes products: name them all, e.g. "Quick: MANGALSUTRA, PENDANT". */
function quickName(lines: any[] | null | undefined): string {
  const names = [...new Set((lines ?? []).sort((a, b) => a.line_no - b.line_no).map((l) => l.product_types?.name).filter(Boolean))];
  return `Quick: ${names.join(", ")}`;
}

// Sublots waiting for the bot: sealed or already with the photographer, and still holding untagged items.
export const Route = createFileRoute("/api/public/batches/open")({
  server: {
    handlers: {
      OPTIONS: preflight,
      GET: cors(async ({ request }) => {
        const g = await botGuard(request, "bot");
        if (g instanceof Response) return g;
        const { data, error } = await g.admin
          .from("sublots")
          .select("id,sublot_no,status,lot_type, lots(lot_no, branches(branch_code)), product_types(name,base_code), items(count), quick_lines(line_no, product_types(name))")
          .in("status", ["sealed", "photography", "ready_to_export"])
          .is("deleted_at", null);
        if (error) return json({ error: error.message }, 500);
        const ids = (data ?? []).map((s: any) => s.id);
        const { data: untagged } = ids.length
          ? await g.admin.from("items").select("sublot_id").in("sublot_id", ids).is("deleted_at", null).is("ser_no", null)
          : { data: [] };
        const waiting = new Set((untagged ?? []).map((i: any) => i.sublot_id));
        const sublots = (data ?? [])
          .filter((s: any) => waiting.has(s.id))
          .map((s: any) => ({
            sublot_id: s.id,
            lot_no: s.lots?.lot_no ?? "",
            sublot_no: s.sublot_no,
            product_name: s.lot_type === "quick" ? quickName(s.quick_lines) : s.product_types?.name ?? "",
            ic: `${s.lots?.branches?.branch_code ?? ""}${s.product_types?.base_code ?? ""}`,
            branch_code: s.lots?.branches?.branch_code ?? "",
            total_items: s.items?.[0]?.count ?? 0,
            status: s.status,
            lot_type: s.lot_type,
          }))
          .sort((a: any, b: any) => a.lot_no.localeCompare(b.lot_no) || a.sublot_no - b.sublot_no);
        return json({ sublots });
      }),
    },
  },
});
