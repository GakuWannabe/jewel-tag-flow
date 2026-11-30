-- Per-sublot trays. The fixed tray master and the "one open session per
-- physical tray" lock are retired: staff add trays to the sublot they are
-- working on, each with its own rows x columns. Letters are given
-- automatically (A..Z, AA, AB..) and are unique across the whole LOT, so two
-- sublots of one packet never both have a "Tray A" on the bench.
--
-- Trays can be added / resized / removed only while _require_editable passes
-- (issued, loading, weighing). From seal onwards they are read-only, because
-- seal orders the tags by tray letter + compartment.

ALTER TABLE public.tray_sessions
  ADD COLUMN lot_id uuid REFERENCES public.lots(id) ON DELETE CASCADE,
  ADD COLUMN tray_label text,
  ADD COLUMN rows int,
  ADD COLUMN columns int,
  ADD COLUMN removed_at timestamptz,
  ADD COLUMN removed_by uuid;
--> statement-breakpoint
UPDATE public.tray_sessions ts
   SET lot_id = s.lot_id, tray_label = t.tray_code, rows = t.rows, columns = t.columns
  FROM public.sublots s, public.trays t
 WHERE s.id = ts.sublot_id AND t.id = ts.tray_id;
--> statement-breakpoint
ALTER TABLE public.tray_sessions
  ALTER COLUMN lot_id SET NOT NULL,
  ALTER COLUMN tray_label SET NOT NULL,
  ALTER COLUMN rows SET NOT NULL,
  ALTER COLUMN columns SET NOT NULL,
  ALTER COLUMN tray_id DROP NOT NULL,
  ADD CONSTRAINT tray_sessions_rows_check CHECK (rows BETWEEN 1 AND 20),
  ADD CONSTRAINT tray_sessions_columns_check CHECK (columns BETWEEN 1 AND 20);
--> statement-breakpoint
DROP INDEX IF EXISTS public.one_open_session_per_tray;
--> statement-breakpoint
-- Cleared sessions are history (earlier sublots reused physical letters), so
-- uniqueness is enforced on live trays only; _next_tray_label never reuses
-- any letter still on record in the lot.
CREATE UNIQUE INDEX tray_label_per_lot ON public.tray_sessions (lot_id, tray_label)
  WHERE removed_at IS NULL AND status <> 'cleared';
--> statement-breakpoint
CREATE INDEX tray_sessions_sublot_idx ON public.tray_sessions (sublot_id) WHERE removed_at IS NULL;
--> statement-breakpoint
DROP FUNCTION IF EXISTS public.open_tray_session(uuid, uuid);
--> statement-breakpoint

-- A..Z, AA..AZ, BA.. (bijective base 26)
CREATE OR REPLACE FUNCTION public._tray_label(n int) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE s text := ''; k int := n + 1;
BEGIN
  WHILE k > 0 LOOP
    k := k - 1;
    s := chr(65 + (k % 26)) || s;
    k := k / 26;
  END LOOP;
  RETURN s;
END $$;
--> statement-breakpoint

-- Lowest letter not held by a tray of this lot. Removed trays free their letter.
CREATE OR REPLACE FUNCTION public._next_tray_label(p_lot uuid) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE n int := 0; l text;
BEGIN
  LOOP
    l := public._tray_label(n);
    EXIT WHEN NOT EXISTS (SELECT 1 FROM tray_sessions WHERE lot_id = p_lot AND tray_label = l AND removed_at IS NULL);
    n := n + 1;
  END LOOP;
  RETURN l;
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.add_tray(p_sublot uuid, p_rows int, p_columns int) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_lot uuid; v_label text; v_id uuid;
BEGIN
  PERFORM public._require_worker();
  PERFORM public._require_editable(p_sublot);
  IF p_rows NOT BETWEEN 1 AND 20 OR p_columns NOT BETWEEN 1 AND 20 THEN
    RAISE EXCEPTION 'Rows and columns must be between 1 and 20';
  END IF;
  SELECT lot_id INTO v_lot FROM sublots WHERE id = p_sublot;
  PERFORM 1 FROM lots WHERE id = v_lot FOR UPDATE;   -- two phones adding at once never share a letter
  v_label := public._next_tray_label(v_lot);
  INSERT INTO tray_sessions (sublot_id, lot_id, tray_label, rows, columns)
  VALUES (p_sublot, v_lot, v_label, p_rows, p_columns) RETURNING id INTO v_id;
  UPDATE sublots SET status = 'loading' WHERE id = p_sublot AND status = 'issued';
  INSERT INTO station_events (sublot_id, station, action) VALUES (p_sublot, 'loading', 'tray_added:' || v_label || ':' || p_rows || 'x' || p_columns);
  RETURN v_id;
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.resize_tray(p_session uuid, p_rows int, p_columns int) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE ses tray_sessions; v_max int;
BEGIN
  PERFORM public._require_worker();
  SELECT * INTO ses FROM tray_sessions WHERE id = p_session AND removed_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Tray not found'; END IF;
  PERFORM public._require_editable(ses.sublot_id);
  IF p_rows NOT BETWEEN 1 AND 20 OR p_columns NOT BETWEEN 1 AND 20 THEN
    RAISE EXCEPTION 'Rows and columns must be between 1 and 20';
  END IF;
  SELECT max(compartment_no) INTO v_max FROM items WHERE tray_session_id = p_session AND deleted_at IS NULL;
  IF v_max > p_rows * p_columns THEN
    RAISE EXCEPTION 'Compartment % is filled — move or clear it first', v_max;
  END IF;
  UPDATE tray_sessions SET rows = p_rows, columns = p_columns, updated_by = auth.uid(), updated_at = now() WHERE id = p_session;
  INSERT INTO station_events (sublot_id, station, action) VALUES (ses.sublot_id, 'loading', 'tray_resized:' || ses.tray_label || ':' || p_rows || 'x' || p_columns);
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.remove_tray(p_session uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE ses tray_sessions;
BEGIN
  PERFORM public._require_worker();
  SELECT * INTO ses FROM tray_sessions WHERE id = p_session AND removed_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Tray not found'; END IF;
  PERFORM public._require_editable(ses.sublot_id);
  IF EXISTS (SELECT 1 FROM items WHERE tray_session_id = p_session AND deleted_at IS NULL) THEN
    RAISE EXCEPTION 'Tray still has products — clear them first';
  END IF;
  UPDATE tray_sessions SET removed_at = now(), removed_by = auth.uid(), status = 'cleared', closed_at = now() WHERE id = p_session;
  INSERT INTO station_events (sublot_id, station, action) VALUES (ses.sublot_id, 'loading', 'tray_removed:' || ses.tray_label);
END $$;
--> statement-breakpoint

GRANT EXECUTE ON FUNCTION public.add_tray(uuid, int, int), public.resize_tray(uuid, int, int), public.remove_tray(uuid) TO authenticated;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION public._next_tray_label(uuid) FROM PUBLIC;
--> statement-breakpoint

-- Size now lives on the session.
CREATE OR REPLACE FUNCTION public.set_compartment(p_session uuid, p_compartment int, p_occupied boolean, p_item_id uuid default null)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
declare ses record; v_item record; v_pcs int; v_count int; v_id uuid;
begin
  perform public._require_worker();
  select ts.*, ts.rows * ts.columns as compartment_count into ses from public.tray_sessions ts where ts.id=p_session and ts.removed_at is null;
  if not found then raise exception 'Session not found'; end if;
  perform public._require_editable(ses.sublot_id);
  if ses.status not in ('empty','loaded') then raise exception 'Tray is past loading'; end if;
  if p_compartment < 1 or p_compartment > ses.compartment_count then raise exception 'Bad compartment'; end if;
  select * into v_item from public.items where tray_session_id=p_session and compartment_no=p_compartment;
  if p_occupied then
    if found then
      if v_item.deleted_at is not null then
        update public.items set deleted_at=null, deleted_by=null, delete_reason=null where id=v_item.id;
      end if;
      return v_item.id;
    end if;
    select pt.default_pcs into v_pcs from public.sublots s join public.product_types pt on pt.id=s.product_type_id where s.id=ses.sublot_id;
    insert into public.items(id, tray_session_id, compartment_no, sublot_id, pcs)
      values (coalesce(p_item_id, gen_random_uuid()), p_session, p_compartment, ses.sublot_id, v_pcs) returning id into v_id;
    insert into public.station_events(item_id, sublot_id, station, action) values (v_id, ses.sublot_id, 'loading', 'loaded');
  else
    if found and v_item.deleted_at is null then
      if v_item.gross_weight is not null then raise exception 'Compartment already weighed'; end if;
      update public.items set deleted_at=now(), deleted_by=auth.uid(), delete_reason='unmarked during loading' where id=v_item.id;
    end if;
    v_id := v_item.id;
  end if;
  select count(*) into v_count from public.items where tray_session_id=p_session and deleted_at is null;
  update public.tray_sessions set status = case when v_count>0 then 'loaded'::session_status else 'empty'::session_status end, holder_id=auth.uid() where id=p_session;
  return v_id;
end $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.move_item(p_item uuid, p_to integer)
 RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $$
declare it record; v_cnt int; other record; v_from int;
begin
  perform public._require_worker();
  select * into it from public.items where id=p_item and deleted_at is null;
  if not found then raise exception 'Item not found'; end if;
  perform public._require_editable(it.sublot_id);
  select ts.rows * ts.columns into v_cnt from public.tray_sessions ts where ts.id=it.tray_session_id;
  if p_to < 1 or p_to > v_cnt then raise exception 'Bad compartment'; end if;
  v_from := it.compartment_no;
  if v_from = p_to then return; end if;
  select * into other from public.items where tray_session_id=it.tray_session_id and compartment_no=p_to;
  if found then
    if other.deleted_at is not null then
      update public.items set compartment_no = -abs(hashtext(other.id::text)) where id=other.id;
      update public.items set compartment_no=p_to, updated_by=auth.uid(), updated_at=now() where id=p_item;
    else
      update public.items set compartment_no = -1 where id=p_item;
      update public.items set compartment_no=v_from, updated_by=auth.uid(), updated_at=now() where id=other.id;
      update public.items set compartment_no=p_to, updated_by=auth.uid(), updated_at=now() where id=p_item;
      insert into public.station_events(item_id, sublot_id, station, action) values (other.id, it.sublot_id, 'loading', 'moved:'||p_to||'->'||v_from);
    end if;
  else
    update public.items set compartment_no=p_to, updated_by=auth.uid(), updated_at=now() where id=p_item;
  end if;
  insert into public.station_events(item_id, sublot_id, station, action) values (p_item, it.sublot_id, 'loading', 'moved:'||v_from||'->'||p_to);
end $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.check_huids(p_huids text[])
returns table(huid text, sublot_id uuid, lot_no text, sublot_no int, assigned_item_id uuid, tray_code text, compartment_no int)
language sql stable security definer set search_path=public as $$
  select hp.huid, hp.sublot_id, l.lot_no, s.sublot_no, hp.assigned_item_id, ts.tray_label, i.compartment_no
  from public.huid_pool hp
  join public.sublots s on s.id=hp.sublot_id join public.lots l on l.id=s.lot_id
  left join public.items i on i.id=hp.assigned_item_id
  left join public.tray_sessions ts on ts.id=i.tray_session_id
  where public.has_any_role(auth.uid()) and hp.huid = any(select upper(trim(x)) from unnest(p_huids) x)
$$;
--> statement-breakpoint

-- Tag order: tray letter (Z before AA), then compartment. Coins (no tray) first, as before.
CREATE OR REPLACE FUNCTION public._do_seal(p_sublot uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE n int; bc text; bcode text;
BEGIN
  SELECT b.branch_code INTO bc FROM sublots s JOIN lots l ON l.id = s.lot_id JOIN branches b ON b.id = l.branch_id WHERE s.id = p_sublot;
  SELECT pt.base_code INTO bcode FROM sublots s JOIN product_types pt ON pt.id = s.product_type_id WHERE s.id = p_sublot;
  WITH ordered AS (
    SELECT i.id, row_number() OVER (ORDER BY length(COALESCE(ts.tray_label, '')), COALESCE(ts.tray_label, ''), i.compartment_no) AS seq
    FROM items i
    LEFT JOIN tray_sessions ts ON ts.id = i.tray_session_id
    WHERE i.sublot_id = p_sublot AND i.deleted_at IS NULL
  )
  UPDATE items i SET sequence = o.seq, compcode = 'A', type = bc, ic = bc || bcode, ser_no = NULL, photo_filename = NULL, updated_at = now()
  FROM ordered o WHERE i.id = o.id;
  GET DIAGNOSTICS n = ROW_COUNT;
  UPDATE sublots SET status = 'sealed', sealed_at = now(), sealed_by = auth.uid(), updated_at = now() WHERE id = p_sublot;
  RETURN n;
END $$;
--> statement-breakpoint

-- Audit rows record the tray letter from the session now.
CREATE OR REPLACE FUNCTION public.correct_item(p_item uuid, p_reason text)
 RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $function$
declare it record; v_tray text; v_huids text; v_status text;
begin
  perform public._require_worker();
  if coalesce(trim(p_reason),'')='' then raise exception 'Reason required'; end if;
  select * into it from public.items where id=p_item and deleted_at is null;
  if not found then raise exception 'Item not found'; end if;
  if it.ser_no is not null then raise exception 'Item has a tag number — unseal first'; end if;
  select status::text into v_status from public.sublots where id=it.sublot_id;
  if v_status in ('sealed','photography','ready_to_export','exported','closed') then raise exception 'Sublot sealed'; end if;
  if not public.is_mgr() and v_status not in ('issued','loading','weighing') then raise exception 'Sublot is locked — call manager'; end if;
  select s.tray_label into v_tray from public.tray_sessions s where s.id=it.tray_session_id;
  select string_agg(p.huid, ',' order by h.position) into v_huids from public.item_huids h join public.huid_pool p on p.id=h.huid_pool_id where h.item_id=p_item and h.removed_at is null;
  insert into public.item_corrections(item_id, sublot_id, tray_code, compartment_no, gross_weight, less_weight, net_weight, pcs, huids, reason, corrected_by)
    values (p_item, it.sublot_id, v_tray, it.compartment_no, it.gross_weight, it.less_weight, it.net_weight, it.pcs, v_huids, trim(p_reason), auth.uid());
  perform public.unassign_item_huids(p_item);
  update public.items set deleted_at=now(), deleted_by=auth.uid(), delete_reason='Marked in error: '||trim(p_reason), hold_flag=null where id=p_item;
  insert into public.hold_events(item_id, action, note) values (p_item, 'corrected', trim(p_reason));
end $function$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.remove_item(p_item uuid, p_reason text)
 RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $function$
declare it record; v_tray text; v_huids text; v_status text;
begin
  if not public.is_mgr() then raise exception 'Manager only'; end if;
  if coalesce(trim(p_reason),'')='' then raise exception 'Reason required'; end if;
  select * into it from public.items where id=p_item and deleted_at is null;
  if not found then raise exception 'Item not found'; end if;
  if it.ser_no is not null then raise exception 'Item has a tag number — unseal first'; end if;
  select status::text into v_status from public.sublots where id=it.sublot_id;
  if v_status in ('sealed','exported','closed') then raise exception 'Sublot sealed'; end if;
  select s.tray_label into v_tray from public.tray_sessions s where s.id=it.tray_session_id;
  select string_agg(p.huid, ',' order by h.position) into v_huids from public.item_huids h join public.huid_pool p on p.id=h.huid_pool_id where h.item_id=p_item and h.removed_at is null;
  insert into public.item_removals(item_id, sublot_id, tray_code, compartment_no, gross_weight, less_weight, net_weight, pcs, huids, hold_flag, reason, removed_by)
    values (p_item, it.sublot_id, v_tray, it.compartment_no, it.gross_weight, it.less_weight, it.net_weight, it.pcs, v_huids, it.hold_flag::text, trim(p_reason), auth.uid());
  perform public.unassign_item_huids(p_item);
  update public.sublot_targets set removed_tags = removed_tags + 1, removed_pieces = removed_pieces + it.pcs,
    removed_net_weight = removed_net_weight + coalesce(it.net_weight,0), updated_by = auth.uid(), updated_at = now()
    where sublot_id = it.sublot_id;
  update public.items set deleted_at=now(), deleted_by=auth.uid(), delete_reason=p_reason, hold_flag=null where id=p_item;
  insert into public.hold_events(item_id, action, note) values (p_item, 'removed', p_reason);
end $function$;
