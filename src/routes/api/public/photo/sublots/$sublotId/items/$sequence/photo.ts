import { createFileRoute } from "@tanstack/react-router";
import { cors, preflight } from "@/lib/cors.server";
import { botGuard, json, photoStatus, PHOTO_BUCKET } from "@/lib/bot-auth.server";

const MAX = 12 * 1024 * 1024;

export const Route = createFileRoute("/api/public/photo/sublots/$sublotId/items/$sequence/photo")({
  server: {
    handlers: {
      OPTIONS: preflight,
      POST: cors(async ({ request, params }) => {
        const g = await botGuard(request, "photo", params.sublotId);
        if (g instanceof Response) return g;
        const seq = Number(params.sequence);
        if (!Number.isInteger(seq) || seq < 1) return json({ error: "Bad sequence" }, 400);
        const { data: s } = await g.admin.from("sublots").select("status").eq("id", params.sublotId).maybeSingle();
        if (!s) return json({ error: "Sublot not found" }, 404);
        if (s.status !== "photography") return json({ error: `Sublot is ${s.status}; not open for photography` }, 409);
        const { data: item } = await g.admin.from("items").select("id,photo_filename,photo_url").eq("sublot_id", params.sublotId).eq("sequence", seq).is("deleted_at", null).maybeSingle();
        if (!item) return json({ error: "No item at that sequence" }, 404);
        const overwrite = new URL(request.url).searchParams.get("overwrite") === "true";
        if (item.photo_url && !overwrite) return json({ error: `Sequence ${seq} already photographed` }, 409);

        const form = await request.formData().catch(() => null);
        const file = form?.get("file");
        if (!file || typeof file === "string") return json({ error: "Missing file field" }, 400);
        if (file.type && !/^image\/jpe?g$/i.test(file.type)) return json({ error: "File must be image/jpeg" }, 415);
        if (file.size === 0) return json({ error: "Empty file" }, 400);
        if (file.size > MAX) return json({ error: "File larger than 12 MB" }, 413);

        // Name is always server-computed; client filenames are ignored. Photography can
        // run before the bot has tagged the item: then the photo is kept under a
        // provisional name and renamed to the ERP filename when the bot reports ser_no.
        const path = `${params.sublotId}/${item.photo_filename ?? `pending-${seq}.jpg`}`;
        if (item.photo_url && item.photo_url !== path) await g.admin.storage.from(PHOTO_BUCKET).remove([item.photo_url]);
        const { error: upErr } = await g.admin.storage.from(PHOTO_BUCKET).upload(path, await file.arrayBuffer(), { upsert: true, contentType: "image/jpeg" });
        if (upErr) return json({ error: `Storage: ${upErr.message}` }, 500);
        await g.admin.from("items").update({ photo_url: path, photo_matched_at: new Date().toISOString(), photo_skipped_at: null, photo_skip_reason: null, photo_delivered_at: null }).eq("id", item.id);

        const { data: all } = await g.admin.from("items").select("photo_url,photo_skipped_at").eq("sublot_id", params.sublotId).is("deleted_at", null);
        return json({
          ok: true, sequence: seq, filename: item.photo_filename ?? null,
          done_count: (all ?? []).filter((i: any) => photoStatus(i) === "done").length,
          skipped_count: (all ?? []).filter((i: any) => photoStatus(i) === "skipped").length,
          total: (all ?? []).length,
        });
      }),
    },
  },
});
