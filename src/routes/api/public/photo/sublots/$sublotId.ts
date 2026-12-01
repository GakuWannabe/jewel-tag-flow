/* eslint-disable @typescript-eslint/no-explicit-any */
import { createFileRoute } from "@tanstack/react-router";
import { cors, preflight } from "@/lib/cors.server";
import { botGuard, json, photoStatus } from "@/lib/bot-auth.server";

// Never returns weights, piece weights or declared totals — the photo device must not see them.
export const Route = createFileRoute("/api/public/photo/sublots/$sublotId")({
  server: {
    handlers: {
      OPTIONS: preflight,
      GET: cors(async ({ request, params }) => {
        const g = await botGuard(request, "photo", params.sublotId);
        if (g instanceof Response) return g;
        const { data: s } = await g.admin.from("sublots").select("id,sublot_no,status,lot_type, lots(lot_no), product_types(name)").eq("id", params.sublotId).is("deleted_at", null).maybeSingle();
        if (!s) return json({ error: "Sublot not found" }, 404);
        if (!["photography", "ready_to_export"].includes(s.status)) return json({ error: `Sublot is ${s.status}; not open for photography` }, 409);
        const { data: items } = await g.admin.from("items")
          .select("sequence,compartment_no,ser_no,compcode,ic,photo_filename,pcs,photo_url,photo_skipped_at,photo_skip_reason,photo_matched_at,quick_line_id, tray_sessions(tray_label,rows,columns)")
          .eq("sublot_id", params.sublotId).is("deleted_at", null).not("sequence", "is", null).order("sequence");
        const trays = new Map<string, any>();
        for (const i of items ?? []) { const t = i.tray_sessions; if (t && !trays.has(t.tray_label)) trays.set(t.tray_label, { tray_code: t.tray_label, rows: t.rows, columns: t.columns }); }
        const first = items?.[0];
        const all = items ?? [];
        return json({
          sublot_id: s.id, lot_no: s.lots?.lot_no, sublot_no: s.sublot_no, compcode: first?.compcode ?? null, ic: first?.ic ?? null,
          product_name: s.lot_type === "quick" ? "Quick entry" : s.product_types?.name ?? null, status: s.status,
          total_items: all.length,
          done_count: all.filter((i: any) => photoStatus(i) === "done").length,
          skipped_count: all.filter((i: any) => photoStatus(i) === "skipped").length,
          trays: [...trays.values()],
          items: (items ?? []).map((i: any) => ({
            // quick-entry rows have no tray: "Q" + row number, in the order they were entered
            sequence: i.sequence, tray_code: i.tray_sessions?.tray_label ?? (i.quick_line_id ? "Q" : null), compartment_no: i.compartment_no, ser_no: i.ser_no,
            filename: i.photo_filename, pcs: i.pcs, status: photoStatus(i),
            skip_reason: photoStatus(i) === "skipped" ? i.photo_skip_reason ?? null : null,
            photographed_at: i.photo_url ? i.photo_matched_at ?? null : null,
          })),
        });
      }),
    },
  },
});
