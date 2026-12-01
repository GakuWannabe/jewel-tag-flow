-- Quick Entry: a small or mixed packet entered on one screen, without creating
-- sublots, trays, loading or separate weigh/HUID passes.
--
-- A quick packet is one lot with one sublot (lot_type 'quick'). The manager types
-- the "lines" (what used to be written on paper: product, vendor, purity, wastage,
-- making, narration) and, optionally, the packet totals (pieces + gross weight).
-- Staff enter one row per tag: pick a line, gross, less, narration, HUID(s).
--
-- Blind control: the totals live in quick_targets, readable only by managers and
-- auditors, and send_quick_packet returns only true/false - the same rule as
-- sublot_targets/close_sublot. A packet with no totals can be sent only by a
-- manager, and that is recorded in reconciliations (mode 'manager_unchecked').

ALTER TABLE public.sublots DROP CONSTRAINT IF EXISTS sublots_lot_type_check;
ALTER TABLE public.sublots ADD CONSTRAINT sublots_lot_type_check CHECK (lot_type = ANY (ARRAY['tray'::text, 'coins'::text, 'quick'::text]));

CREATE TABLE IF NOT EXISTS public.quick_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sublot_id uuid NOT NULL REFERENCES public.sublots(id) ON DELETE CASCADE,
  line_no integer NOT NULL CHECK (line_no BETWEEN 1 AND 9),
  product_type_id uuid NOT NULL REFERENCES public.product_types(id),
  vendor_id uuid REFERENCES public.vendors(id),
  purity_id uuid REFERENCES public.purities(id),
  melting numeric,
  wastage_pct numeric NOT NULL DEFAULT 0,
  making_value numeric NOT NULL DEFAULT 0,
  making_type making_type NOT NULL DEFAULT 'per_gram',
  narration text,
  created_by uuid DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid,
  updated_at timestamptz,
  UNIQUE (sublot_id, line_no)
);
GRANT SELECT ON public.quick_lines TO authenticated;
GRANT ALL ON public.quick_lines TO service_role;
ALTER TABLE public.quick_lines ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "any role reads quick lines" ON public.quick_lines;
CREATE POLICY "any role reads quick lines" ON public.quick_lines FOR SELECT TO authenticated USING (public.has_any_role(auth.uid()));

ALTER TABLE public.items ADD COLUMN IF NOT EXISTS quick_line_id uuid REFERENCES public.quick_lines(id);
-- quick rows have no tray: the row number (compartment_no) is unique within the sublot
CREATE UNIQUE INDEX IF NOT EXISTS items_quick_row_key ON public.items (sublot_id, compartment_no) WHERE quick_line_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.quick_targets (
  sublot_id uuid PRIMARY KEY REFERENCES public.sublots(id) ON DELETE CASCADE,
  declared_pieces integer NOT NULL CHECK (declared_pieces > 0),
  declared_gross_weight numeric NOT NULL CHECK (declared_gross_weight > 0),
  created_by uuid DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT ON public.quick_targets TO authenticated;
GRANT ALL ON public.quick_targets TO service_role;
ALTER TABLE public.quick_targets ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "mgr/aud read quick targets" ON public.quick_targets;
CREATE POLICY "mgr/aud read quick targets" ON public.quick_targets FOR SELECT TO authenticated USING (public.is_mgr_or_aud());

ALTER TABLE public.reconciliations ADD COLUMN IF NOT EXISTS entered_gross numeric;
ALTER TABLE public.reconciliations ADD COLUMN IF NOT EXISTS target_gross numeric;
ALTER TABLE public.reconciliations ADD COLUMN IF NOT EXISTS mode text NOT NULL DEFAULT 'blind';

-- ---------------------------------------------------------------- helpers

CREATE OR REPLACE FUNCTION public._require_quick(p_sublot uuid)
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public' AS $$
BEGIN
  PERFORM 1 FROM sublots WHERE id = p_sublot AND lot_type = 'quick' AND deleted_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Not a quick entry packet'; END IF;
END $$;

-- Writes the packet's lines. Lines are matched by line_no; a line that rows already
-- use can be corrected (it is the manager's slip) but not removed.
CREATE OR REPLACE FUNCTION public._quick_put_lines(p_sublot uuid, p_lines jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE l jsonb; v_branch uuid; v_pt record; v_purity record; v_no int; seen int[] := '{}';
BEGIN
  IF jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN RAISE EXCEPTION 'Add at least one line'; END IF;
  IF jsonb_array_length(p_lines) > 9 THEN RAISE EXCEPTION 'At most 9 lines per packet'; END IF;
  SELECT l2.branch_id INTO v_branch FROM sublots s JOIN lots l2 ON l2.id = s.lot_id WHERE s.id = p_sublot;
  FOR l IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    v_no := (l->>'line_no')::int;
    IF v_no IS NULL OR v_no < 1 OR v_no > 9 THEN RAISE EXCEPTION 'Line numbers are 1 to 9'; END IF;
    IF v_no = ANY(seen) THEN RAISE EXCEPTION 'Line % is listed twice', v_no; END IF;
    seen := seen || v_no;
    SELECT * INTO v_pt FROM product_types WHERE id = (l->>'product_type_id')::uuid;
    IF NOT FOUND THEN RAISE EXCEPTION 'Line %: choose a product', v_no; END IF;
    IF v_pt.branch_id <> v_branch THEN RAISE EXCEPTION 'Line %: % belongs to another branch', v_no, v_pt.name; END IF;
    SELECT * INTO v_purity FROM purities WHERE id = NULLIF(l->>'purity_id', '')::uuid;
    IF v_purity.id IS NULL THEN RAISE EXCEPTION 'Line %: choose the purity', v_no; END IF;
    IF COALESCE((l->>'wastage_pct')::numeric, 0) < 0 OR COALESCE((l->>'making_value')::numeric, 0) < 0 THEN
      RAISE EXCEPTION 'Line %: wastage and making cannot be negative', v_no;
    END IF;
    INSERT INTO quick_lines (sublot_id, line_no, product_type_id, vendor_id, purity_id, melting, wastage_pct, making_value, making_type, narration)
    VALUES (p_sublot, v_no, v_pt.id, NULLIF(l->>'vendor_id', '')::uuid, v_purity.id,
            COALESCE(NULLIF(l->>'melting', '')::numeric, v_purity.melting),
            COALESCE(NULLIF(l->>'wastage_pct', '')::numeric, 0), COALESCE(NULLIF(l->>'making_value', '')::numeric, 0),
            COALESCE(NULLIF(l->>'making_type', ''), 'per_gram')::making_type, NULLIF(upper(trim(l->>'narration')), ''))
    ON CONFLICT (sublot_id, line_no) DO UPDATE SET
      product_type_id = EXCLUDED.product_type_id, vendor_id = EXCLUDED.vendor_id, purity_id = EXCLUDED.purity_id,
      melting = EXCLUDED.melting, wastage_pct = EXCLUDED.wastage_pct, making_value = EXCLUDED.making_value,
      making_type = EXCLUDED.making_type, narration = EXCLUDED.narration, updated_by = auth.uid(), updated_at = now();
  END LOOP;
  IF EXISTS (SELECT 1 FROM quick_lines ql WHERE ql.sublot_id = p_sublot AND NOT ql.line_no = ANY(seen)
             AND EXISTS (SELECT 1 FROM items i WHERE i.quick_line_id = ql.id AND i.deleted_at IS NULL)) THEN
    RAISE EXCEPTION 'A line that rows already use cannot be removed';
  END IF;
  DELETE FROM quick_lines ql WHERE ql.sublot_id = p_sublot AND NOT ql.line_no = ANY(seen)
    AND NOT EXISTS (SELECT 1 FROM items i WHERE i.quick_line_id = ql.id);
END $$;

-- ---------------------------------------------------------------- manager

-- One call creates the lot, the sublot, the lines and (optionally) the totals.
CREATE OR REPLACE FUNCTION public.create_quick_packet(p_branch uuid, p_lines jsonb, p_pieces integer DEFAULT NULL, p_gross numeric DEFAULT NULL, p_notes text DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v_no text; v_lot uuid; v_sub uuid; v_first record;
BEGIN
  IF NOT public.is_mgr() THEN RAISE EXCEPTION 'managers only'; END IF;
  IF (p_pieces IS NULL) <> (p_gross IS NULL) THEN RAISE EXCEPTION 'Enter both pieces and gross weight, or neither'; END IF;
  PERFORM 1 FROM branches WHERE id = p_branch AND active;
  IF NOT FOUND THEN RAISE EXCEPTION 'Choose a branch'; END IF;
  LOOP
    SELECT 'L' || (COALESCE(max(NULLIF(regexp_replace(lot_no, '^L', ''), '')::bigint), 0) + 1)::text INTO v_no
      FROM lots WHERE branch_id = p_branch AND lot_no ~ '^L?[0-9]+$';
    BEGIN
      INSERT INTO lots (lot_no, branch_id, received_date, notes) VALUES (v_no, p_branch, CURRENT_DATE, COALESCE(p_notes, 'Quick entry'))
      RETURNING id INTO v_lot;
      EXIT;
    EXCEPTION WHEN unique_violation THEN CONTINUE;
    END;
  END LOOP;
  -- the sublot carries the first line's values so anything reading sublot pricing still works
  SELECT * INTO v_first FROM jsonb_to_record((SELECT e FROM jsonb_array_elements(p_lines) e ORDER BY (e->>'line_no')::int LIMIT 1))
    AS x(product_type_id uuid, vendor_id text, purity_id text);
  IF v_first.product_type_id IS NULL THEN RAISE EXCEPTION 'Add at least one line'; END IF;
  INSERT INTO sublots (lot_id, sublot_no, product_type_id, status, lot_type, vendor_id, purity_id)
  VALUES (v_lot, 1, v_first.product_type_id, 'issued', 'quick', NULLIF(v_first.vendor_id, '')::uuid, NULLIF(v_first.purity_id, '')::uuid)
  RETURNING id INTO v_sub;
  PERFORM public._quick_put_lines(v_sub, p_lines);
  IF p_pieces IS NOT NULL THEN
    INSERT INTO quick_targets (sublot_id, declared_pieces, declared_gross_weight) VALUES (v_sub, p_pieces, round(p_gross, 3));
  END IF;
  RETURN v_sub;
END $$;

CREATE OR REPLACE FUNCTION public.quick_save_lines(p_sublot uuid, p_lines jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
BEGIN
  IF NOT public.is_mgr() THEN RAISE EXCEPTION 'managers only'; END IF;
  PERFORM public._require_quick(p_sublot);
  PERFORM public._require_editable(p_sublot);
  PERFORM public._quick_put_lines(p_sublot, p_lines);
END $$;

-- Totals can be added later (e.g. the manager hands the packet to staff after all),
-- but never changed: declared figures are immutable.
CREATE OR REPLACE FUNCTION public.quick_set_totals(p_sublot uuid, p_pieces integer, p_gross numeric)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
BEGIN
  IF NOT public.is_mgr() THEN RAISE EXCEPTION 'managers only'; END IF;
  PERFORM public._require_quick(p_sublot);
  PERFORM public._require_editable(p_sublot);
  IF p_pieces IS NULL OR p_pieces < 1 OR p_gross IS NULL OR p_gross <= 0 THEN RAISE EXCEPTION 'Enter pieces and gross weight'; END IF;
  INSERT INTO quick_targets (sublot_id, declared_pieces, declared_gross_weight) VALUES (p_sublot, p_pieces, round(p_gross, 3));
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'This packet already has totals - they cannot be changed';
END $$;

-- ---------------------------------------------------------------- staff

-- One row = one tag. Creates the row (client-generated id, so an offline retry is
-- harmless) or updates it, and assigns its HUIDs in the same transaction.
CREATE OR REPLACE FUNCTION public.quick_save_item(p_item uuid, p_sublot uuid, p_line integer, p_gross numeric, p_less numeric, p_narration text, p_huids text[])
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v_line record; v_pt record; v_item record; v_pcs int; v_row int;
BEGIN
  PERFORM public._require_worker();
  PERFORM public._require_quick(p_sublot);
  PERFORM public._require_editable(p_sublot);
  SELECT * INTO v_line FROM quick_lines WHERE sublot_id = p_sublot AND line_no = p_line;
  IF NOT FOUND THEN RAISE EXCEPTION 'Line % does not exist in this packet', p_line; END IF;
  SELECT * INTO v_pt FROM product_types WHERE id = v_line.product_type_id;
  IF p_gross IS NULL OR p_gross <= 0 THEN RAISE EXCEPTION 'Gross weight required'; END IF;
  IF COALESCE(p_less, 0) < 0 OR COALESCE(p_less, 0) >= p_gross THEN RAISE EXCEPTION 'Less weight must be below gross'; END IF;
  v_pcs := COALESCE(array_length(p_huids, 1), 0);
  IF v_pcs = 0 THEN RAISE EXCEPTION 'Enter the HUID'; END IF;
  IF NOT v_pcs = ANY(COALESCE(v_pt.allowed_pcs, ARRAY[v_pt.default_pcs])) THEN
    RAISE EXCEPTION '% takes % HUID(s) per tag, not % (change it in Master data if this is wrong)',
      v_pt.name, array_to_string(COALESCE(v_pt.allowed_pcs, ARRAY[v_pt.default_pcs]), ' or '), v_pcs;
  END IF;

  SELECT * INTO v_item FROM items WHERE id = p_item;
  IF FOUND THEN
    IF v_item.sublot_id <> p_sublot OR v_item.quick_line_id IS NULL THEN RAISE EXCEPTION 'Row belongs to another packet'; END IF;
    IF v_item.deleted_at IS NOT NULL THEN RAISE EXCEPTION 'This row was deleted'; END IF;
    PERFORM public.unassign_item_huids(p_item);
    UPDATE items SET quick_line_id = v_line.id, gross_weight = round(p_gross, 3), less_weight = round(COALESCE(p_less, 0), 3),
      pcs = v_pcs, narration = NULLIF(upper(trim(p_narration)), ''), weighed_by = auth.uid(), weighed_at = now(),
      updated_by = auth.uid(), updated_at = now()
    WHERE id = p_item;
    v_row := v_item.compartment_no;
  ELSE
    LOOP
      SELECT COALESCE(max(compartment_no), 0) + 1 INTO v_row FROM items WHERE sublot_id = p_sublot;
      BEGIN
        INSERT INTO items (id, tray_session_id, compartment_no, sublot_id, quick_line_id, gross_weight, less_weight, pcs, narration, weighed_by, weighed_at)
        VALUES (p_item, NULL, v_row, p_sublot, v_line.id, round(p_gross, 3), round(COALESCE(p_less, 0), 3), v_pcs,
                NULLIF(upper(trim(p_narration)), ''), auth.uid(), now());
        EXIT;
      EXCEPTION WHEN unique_violation THEN
        IF EXISTS (SELECT 1 FROM items WHERE id = p_item) THEN RAISE; END IF;   -- not a row-number race
      END;
    END LOOP;
    INSERT INTO station_events (item_id, sublot_id, station, action) VALUES (p_item, p_sublot, 'weighing', 'weighed');
  END IF;
  PERFORM public.assign_item_huids(p_item, p_huids);
  RETURN v_row;
END $$;

-- A row typed by mistake (double entry, wrong packet). The piece itself is still in
-- the packet, so this is a correction, not a removal: the totals are not changed and
-- a genuinely missing piece still fails the count.
CREATE OR REPLACE FUNCTION public.quick_delete_item(p_item uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v_item record;
BEGIN
  PERFORM public._require_worker();
  SELECT * INTO v_item FROM items WHERE id = p_item AND deleted_at IS NULL AND quick_line_id IS NOT NULL;
  IF NOT FOUND THEN RETURN; END IF;           -- already gone: an offline retry
  PERFORM public._require_editable(v_item.sublot_id);
  PERFORM public.unassign_item_huids(p_item);
  UPDATE items SET deleted_at = now(), deleted_by = auth.uid(), delete_reason = 'row deleted in quick entry' WHERE id = p_item;
  INSERT INTO station_events (item_id, sublot_id, station, action) VALUES (p_item, v_item.sublot_id, 'weighing', 'row_deleted');
END $$;

-- Blind: returns only whether the packet passed. On a mismatch the packet halts for
-- a manager (override with a reason, or reopen), exactly like close_sublot.
CREATE OR REPLACE FUNCTION public.send_quick_packet(p_sublot uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE t quick_targets; et int; ep int; eg numeric; bad int; tol numeric; pass boolean; s_status sublot_status;
BEGIN
  PERFORM public._require_worker();
  PERFORM public._require_quick(p_sublot);
  SELECT status INTO s_status FROM sublots WHERE id = p_sublot;
  IF s_status NOT IN ('issued', 'loading', 'weighing') THEN RAISE EXCEPTION 'Packet is % - cannot send', s_status; END IF;
  SELECT count(*), COALESCE(sum(pcs), 0), COALESCE(sum(gross_weight), 0) INTO et, ep, eg
    FROM items WHERE sublot_id = p_sublot AND deleted_at IS NULL;
  IF et = 0 THEN RAISE EXCEPTION 'No rows entered'; END IF;
  SELECT count(*) INTO bad FROM items i WHERE i.sublot_id = p_sublot AND i.deleted_at IS NULL
    AND (i.gross_weight IS NULL OR i.hold_flag IS NOT NULL
         OR (SELECT count(*) FROM item_huids ih WHERE ih.item_id = i.id AND ih.removed_at IS NULL) <> i.pcs);
  IF bad > 0 THEN RAISE EXCEPTION '% row(s) are incomplete', bad; END IF;

  SELECT * INTO t FROM quick_targets WHERE sublot_id = p_sublot;
  IF t.sublot_id IS NULL THEN
    IF NOT public.is_mgr() THEN RAISE EXCEPTION 'The manager has not entered this packet''s totals yet'; END IF;
    INSERT INTO reconciliations (sublot_id, passed, entered_pcs, entered_tags, entered_gross, mode)
    VALUES (p_sublot, true, ep, et, eg, 'manager_unchecked');
    PERFORM public._do_seal(p_sublot);
    RETURN true;
  END IF;
  tol := t.declared_pieces * 0.005;           -- same 5 mg per piece as close_sublot
  pass := ep = t.declared_pieces AND abs(eg - t.declared_gross_weight) <= tol;
  INSERT INTO reconciliations (sublot_id, passed, entered_pcs, target_pcs, entered_tags, entered_gross, target_gross, tolerance, mode)
  VALUES (p_sublot, pass, ep, t.declared_pieces, et, eg, t.declared_gross_weight, tol, 'blind');
  IF pass THEN
    PERFORM public._do_seal(p_sublot);
    RETURN true;
  END IF;
  UPDATE sublots SET status = 'halted', halt_reason = 'reconciliation_failed', updated_at = now() WHERE id = p_sublot;
  RETURN false;
END $$;

-- Whether the manager has entered totals - yes/no only, never the figures - so the
-- screen can say "only a manager can send this" before anyone tries.
CREATE OR REPLACE FUNCTION public.quick_has_totals(p_sublot uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $$
  SELECT public.has_any_role(auth.uid()) AND EXISTS (SELECT 1 FROM quick_targets WHERE sublot_id = p_sublot)
$$;

-- ---------------------------------------------------------------- seal & override

-- Unchanged for tray and coins sublots. Quick rows take their item code from their
-- own line's product, and are numbered in the order they were entered.
CREATE OR REPLACE FUNCTION public._do_seal(p_sublot uuid)
 RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
DECLARE n int; bc text; bcode text;
BEGIN
  SELECT b.branch_code INTO bc FROM sublots s JOIN lots l ON l.id = s.lot_id JOIN branches b ON b.id = l.branch_id WHERE s.id = p_sublot;
  SELECT pt.base_code INTO bcode FROM sublots s JOIN product_types pt ON pt.id = s.product_type_id WHERE s.id = p_sublot;
  WITH ordered AS (
    SELECT i.id, row_number() OVER (ORDER BY length(COALESCE(ts.tray_label, '')), COALESCE(ts.tray_label, ''), i.compartment_no) AS seq,
           qpt.base_code AS line_code
    FROM items i
    LEFT JOIN tray_sessions ts ON ts.id = i.tray_session_id
    LEFT JOIN quick_lines ql ON ql.id = i.quick_line_id
    LEFT JOIN product_types qpt ON qpt.id = ql.product_type_id
    WHERE i.sublot_id = p_sublot AND i.deleted_at IS NULL
  )
  UPDATE items i SET sequence = o.seq, compcode = 'A', type = bc, ic = bc || COALESCE(o.line_code, bcode),
         ser_no = NULL, photo_filename = NULL, updated_at = now()
  FROM ordered o WHERE i.id = o.id;
  GET DIAGNOSTICS n = ROW_COUNT;
  UPDATE sublots
     SET status = CASE WHEN lot_type = 'coins' THEN 'sealed'::sublot_status ELSE 'photography'::sublot_status END,
         sealed_at = now(), sealed_by = auth.uid(), updated_at = now()
   WHERE id = p_sublot;
  RETURN n;
END $function$;

-- Unchanged, except a halted quick packet records its own totals (pieces + gross).
CREATE OR REPLACE FUNCTION public.override_variance(p_sublot uuid, p_reason text)
 RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
DECLARE t sublot_targets; q quick_targets; et int; ep int; en numeric; eg numeric; hr int;
BEGIN
  IF NOT public.is_mgr() THEN RAISE EXCEPTION 'managers only'; END IF;
  IF length(trim(p_reason)) < 10 THEN RAISE EXCEPTION 'Reason must be at least 10 characters'; END IF;
  PERFORM 1 FROM sublots WHERE id = p_sublot AND status = 'halted' AND deleted_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Only a halted sublot can be overridden'; END IF;
  SELECT * INTO t FROM sublot_targets WHERE sublot_id = p_sublot;
  SELECT * INTO q FROM quick_targets WHERE sublot_id = p_sublot;
  SELECT count(*), COALESCE(sum(i.pcs),0), COALESCE(sum(i.net_weight),0), COALESCE(sum(i.gross_weight),0) INTO et, ep, en, eg
    FROM items i WHERE i.sublot_id = p_sublot AND i.deleted_at IS NULL;
  SELECT count(*) INTO hr FROM huid_pool WHERE sublot_id = p_sublot AND deleted_at IS NULL AND assigned_item_id IS NULL;
  INSERT INTO variance_overrides (sublot_id, reason, declared_snapshot, actual_snapshot)
  VALUES (p_sublot, trim(p_reason),
    CASE WHEN q.sublot_id IS NOT NULL
      THEN jsonb_build_object('pieces', q.declared_pieces, 'gross_weight', q.declared_gross_weight)
      ELSE jsonb_build_object('tags', t.declared_tags, 'pieces', t.declared_pieces, 'net_weight', t.declared_net_weight,
        'removed_tags', t.removed_tags, 'removed_pieces', t.removed_pieces, 'removed_net_weight', t.removed_net_weight) END,
    jsonb_build_object('tags', et, 'pieces', ep, 'net_weight', en, 'gross_weight', eg, 'huids_remaining', hr));
  PERFORM public._do_seal(p_sublot);
END $function$;

GRANT EXECUTE ON FUNCTION public.create_quick_packet(uuid, jsonb, integer, numeric, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.quick_save_lines(uuid, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.quick_set_totals(uuid, integer, numeric) TO authenticated;
GRANT EXECUTE ON FUNCTION public.quick_save_item(uuid, uuid, integer, numeric, numeric, text, text[]) TO authenticated;
GRANT EXECUTE ON FUNCTION public.quick_delete_item(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.send_quick_packet(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.quick_has_totals(uuid) TO authenticated;
REVOKE EXECUTE ON FUNCTION public._quick_put_lines(uuid, jsonb) FROM PUBLIC, authenticated, anon;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND tablename = 'quick_lines') THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.quick_lines;
  END IF;
END $$;
