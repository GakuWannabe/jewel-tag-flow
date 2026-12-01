-- Quick entry: number the tags product by product.
--
-- The ERP bot opens one product screen per item code and enters that product's
-- rows before moving to the next. 0019 numbered quick rows in typing order
-- (MS, PD, MS, PD...), so the bot's order (MS, MS, PD, PD) no longer matched the
-- sequence numbers, and "start from #N" after a stop could re-run rows that had
-- already printed. Rows are now numbered by item code, then line, then row, so
-- sequence order is exactly the order the bot types and prints them.
-- Tray and coins sublots: unchanged (no quick line, so the extra keys are empty).
CREATE OR REPLACE FUNCTION public._do_seal(p_sublot uuid)
 RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
DECLARE n int; bc text; bcode text;
BEGIN
  SELECT b.branch_code INTO bc FROM sublots s JOIN lots l ON l.id = s.lot_id JOIN branches b ON b.id = l.branch_id WHERE s.id = p_sublot;
  SELECT pt.base_code INTO bcode FROM sublots s JOIN product_types pt ON pt.id = s.product_type_id WHERE s.id = p_sublot;
  WITH ordered AS (
    SELECT i.id,
           row_number() OVER (ORDER BY length(COALESCE(ts.tray_label, '')), COALESCE(ts.tray_label, ''),
                                       COALESCE(qpt.base_code, ''), COALESCE(ql.line_no, 0), i.compartment_no) AS seq,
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
