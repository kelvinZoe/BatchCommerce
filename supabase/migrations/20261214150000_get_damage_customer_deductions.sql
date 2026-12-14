-- Damage viewers can see the allocation for a specific damage record without
-- gaining general access to client contacts or other shops' orders.
CREATE OR REPLACE FUNCTION public.get_damage_customer_deductions(p_shop_id uuid, p_damage_id bigint)
RETURNS TABLE (order_id bigint, client_name text, original_quantity integer,
               adjusted_quantity integer, damaged_quantity integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  IF NOT public.has_shop_permission(p_shop_id, 'damaged_items', 'view') THEN
    RAISE EXCEPTION 'You do not have permission to view damage deductions.' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  WITH damage AS (
    SELECT d.* FROM public.damaged_items d WHERE d.shop_id = p_shop_id AND d.id = p_damage_id
  ), exact_rows AS (
    SELECT a.* FROM public.damage_order_allocations a
    JOIN damage d ON a.damaged_item_id = d.id
    WHERE a.shop_id = p_shop_id AND a.is_active
  ), legacy_rows AS (
    -- Older Arrivals saves did not populate damaged_item_id. Use their arrival
    -- link only if that batch-product has exactly one candidate damage record.
    SELECT a.* FROM damage d
    JOIN public.arrival_items ai ON ai.shop_id = d.shop_id AND ai.batch_id = d.batch_id
      AND ai.batch_product_id = d.batch_product_id AND ai.product_id = d.product_id
    JOIN public.damage_order_allocations a ON a.shop_id = ai.shop_id AND a.arrival_item_id = ai.id
      AND a.product_id = d.product_id
    WHERE a.is_active AND a.damaged_item_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM exact_rows)
      AND NOT EXISTS (
        SELECT 1 FROM public.damaged_items other WHERE other.shop_id = d.shop_id
          AND other.id <> d.id AND other.batch_id = d.batch_id AND other.product_id = d.product_id
      )
  ), matched AS (
    SELECT e.* FROM exact_rows e
    UNION ALL
    SELECT l.* FROM legacy_rows l
    WHERE (SELECT sum(l2.damaged_quantity) FROM legacy_rows l2) =
      (SELECT coalesce(nullif((to_jsonb(d)->>'damaged_qty')::integer, 0),
                       nullif((to_jsonb(d)->>'damaged_quantity')::integer, 0),
                       (to_jsonb(d)->>'quantity')::integer) FROM damage d)
  )
  SELECT o.id, coalesce(c.name, 'Unknown client'), a.original_quantity,
         a.adjusted_quantity, a.damaged_quantity
  FROM matched a
  JOIN public.order_items oi ON oi.id = a.order_item_id AND oi.shop_id = a.shop_id
  JOIN public.orders o ON o.id = oi.order_id AND o.shop_id = a.shop_id
  LEFT JOIN public.customers c ON c.id = coalesce(a.client_id, o.customer_id) AND c.shop_id = a.shop_id
  WHERE a.damaged_quantity > 0
  ORDER BY c.name, o.id, a.id;
END;
$$;

REVOKE ALL ON FUNCTION public.get_damage_customer_deductions(uuid, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_damage_customer_deductions(uuid, bigint) TO authenticated;
NOTIFY pgrst, 'reload schema';
