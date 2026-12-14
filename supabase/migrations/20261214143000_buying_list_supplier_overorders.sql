BEGIN;

-- Add for Stock is for unlisted products. Extras on existing rows are entered
-- as supplier order quantities and isolated from customer stock at Arrivals.
CREATE OR REPLACE FUNCTION public.add_buying_list_stock(
  p_shop_id uuid, p_batch_id bigint, p_product_id bigint, p_quantity integer
) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_batch_product bigint;
  v_item bigint;
BEGIN
  IF NOT public.has_shop_permission(p_shop_id, 'buying_list', 'create') THEN
    RAISE EXCEPTION 'You do not have permission to add stock to this buying list.' USING ERRCODE = '42501';
  END IF;
  IF p_quantity IS NULL OR p_quantity NOT BETWEEN 1 AND 1000000 THEN
    RAISE EXCEPTION 'Enter a whole quantity between 1 and 1,000,000.' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM public.batches WHERE shop_id = p_shop_id AND id = p_batch_id AND status = 'closed' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Close the batch before adding stock purchases.'; END IF;

  INSERT INTO public.batch_products
    (shop_id, batch_id, product_id, preorder_price, stock_price, stock_discount_min_qty, stock_discount_price)
  SELECT p_shop_id, p_batch_id, p.id, p.preorder_price, p.stock_price, p.stock_discount_min_qty, p.stock_discount_price
  FROM public.products p WHERE p.shop_id = p_shop_id AND p.id = p_product_id AND p.is_active
  ON CONFLICT (batch_id, product_id) DO NOTHING;

  SELECT bp.id INTO v_batch_product
  FROM public.batch_products bp JOIN public.products p ON p.id = bp.product_id AND p.shop_id = bp.shop_id
  WHERE bp.shop_id = p_shop_id AND bp.batch_id = p_batch_id AND p.id = p_product_id AND p.is_active;
  IF NOT FOUND THEN RAISE EXCEPTION 'Product not available in this shop.'; END IF;
  IF EXISTS (SELECT 1 FROM public.arrival_items WHERE shop_id = p_shop_id
             AND batch_id = p_batch_id AND batch_product_id = v_batch_product) THEN
    RAISE EXCEPTION 'This product is already in Arrivals.';
  END IF;

  INSERT INTO public.buying_list
    (shop_id, batch_id, batch_product_id, product_id, requested_qty, stock_requested_qty, source)
  VALUES (p_shop_id, p_batch_id, v_batch_product, p_product_id, p_quantity, p_quantity, 'shop')
  ON CONFLICT (batch_id, batch_product_id) DO NOTHING
  RETURNING id INTO v_item;
  IF v_item IS NULL THEN RAISE EXCEPTION 'This product is already on the buying list. Use Qty Ordered to buy extra units.'; END IF;
  RETURN v_item;
END;
$$;

REVOKE ALL ON FUNCTION public.add_buying_list_stock(uuid, bigint, bigint, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.add_buying_list_stock(uuid, bigint, bigint, integer) TO authenticated;

CREATE OR REPLACE FUNCTION public.snapshot_arrival_customer_demand()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  PERFORM 1 FROM public.batches WHERE shop_id = NEW.shop_id AND id = NEW.batch_id FOR UPDATE;
  NEW.customer_requested_qty := NULL;
  IF EXISTS (
    SELECT 1 FROM public.buying_list b
    WHERE b.shop_id = NEW.shop_id AND b.batch_id = NEW.batch_id
      AND b.batch_product_id = NEW.batch_product_id AND (b.stock_requested_qty > 0 OR NEW.requested_qty > b.requested_qty)
  ) THEN
    SELECT COALESCE(sum(oi.quantity), 0)::integer INTO NEW.customer_requested_qty
    FROM public.order_items oi JOIN public.orders o ON o.id = oi.order_id AND o.shop_id = oi.shop_id
    WHERE oi.shop_id = NEW.shop_id AND o.batch_id = NEW.batch_id AND oi.batch_product_id = NEW.batch_product_id;
  END IF;
  RETURN NEW;
END;
$$;

COMMIT;
NOTIFY pgrst, 'reload schema';
