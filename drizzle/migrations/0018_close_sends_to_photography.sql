-- Closing a tray sublot now sends it straight to the photographer.
-- Photography no longer waits for the ERP bot: photos are stored under a
-- provisional name and renamed to the ERP filename when the bot reports the
-- tag number (see /api/public/batches/:id/items/:seq/result). The bot picks
-- up any sublot that still has untagged items, whatever its photo status.
-- Coins sublots never come through here (they are created already sealed).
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
  UPDATE sublots
     SET status = CASE WHEN lot_type = 'coins' THEN 'sealed'::sublot_status ELSE 'photography'::sublot_status END,
         sealed_at = now(), sealed_by = auth.uid(), updated_at = now()
   WHERE id = p_sublot;
  RETURN n;
END $$;
