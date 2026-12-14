BEGIN;

-- Legacy audit triggers must also work from an empty search path.
CREATE OR REPLACE FUNCTION public.set_actor_fields()
RETURNS TRIGGER AS $$
DECLARE
  actor_id BIGINT;
  payload JSONB;
BEGIN
  actor_id := public.current_app_user_id();
  payload := to_jsonb(NEW);

  IF TG_OP = 'INSERT' THEN
    IF NOT (payload ? 'created_by') OR COALESCE(payload->>'created_by', '') = '' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object('created_by', actor_id));
    END IF;
    IF TG_ARGV[0] IS DISTINCT FROM 'created_only' AND (NOT (payload ? 'updated_by') OR COALESCE(payload->>'updated_by', '') = '') THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object('updated_by', actor_id));
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NOT (payload ? 'updated_by') OR COALESCE(payload->>'updated_by', '') = '' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object('updated_by', actor_id));
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION public.audit_log_write()
RETURNS TRIGGER AS $$
DECLARE
  actor_id BIGINT;
  entity_uuid_val UUID;
  payload JSONB;
  shop_uuid UUID;
BEGIN
  actor_id := public.current_app_user_id();

  IF TG_OP = 'DELETE' THEN
    payload := to_jsonb(OLD);
  ELSE
    payload := to_jsonb(NEW);
  END IF;

  shop_uuid := NULLIF(payload->>'shop_id', '')::UUID;

  IF shop_uuid IS NULL THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;

    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    entity_uuid_val := COALESCE(
      NULLIF(payload->>'order_uuid', '')::uuid,
      NULLIF(payload->>'sale_uuid', '')::uuid
    );

    INSERT INTO public.audit_log (
      shop_id,
      actor_user_id,
      action,
      entity_table,
      entity_id,
      entity_uuid,
      before_data,
      after_data
    ) VALUES (
      shop_uuid,
      actor_id,
      'insert',
      TG_TABLE_NAME,
      NULLIF(payload->>'id', '')::BIGINT,
      entity_uuid_val,
      NULL,
      payload
    );
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    entity_uuid_val := COALESCE(
      NULLIF(payload->>'order_uuid', '')::uuid,
      NULLIF(payload->>'sale_uuid', '')::uuid
    );

    INSERT INTO public.audit_log (
      shop_id,
      actor_user_id,
      action,
      entity_table,
      entity_id,
      entity_uuid,
      before_data,
      after_data
    ) VALUES (
      shop_uuid,
      actor_id,
      'update',
      TG_TABLE_NAME,
      NULLIF(payload->>'id', '')::BIGINT,
      entity_uuid_val,
      to_jsonb(OLD),
      payload
    );
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    entity_uuid_val := COALESCE(
      NULLIF(payload->>'order_uuid', '')::uuid,
      NULLIF(payload->>'sale_uuid', '')::uuid
    );

    INSERT INTO public.audit_log (
      shop_id,
      actor_user_id,
      action,
      entity_table,
      entity_id,
      entity_uuid,
      before_data,
      after_data
    ) VALUES (
      shop_uuid,
      actor_id,
      'delete',
      TG_TABLE_NAME,
      NULLIF(payload->>'id', '')::BIGINT,
      entity_uuid_val,
      payload,
      NULL
    );
    RETURN OLD;
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

ALTER TABLE public.buying_list ADD COLUMN stock_requested_qty integer NOT NULL DEFAULT 0
  CHECK (stock_requested_qty >= 0 AND stock_requested_qty <= requested_qty);
ALTER TABLE public.arrival_items ADD COLUMN customer_requested_qty integer
  CHECK (customer_requested_qty >= 0);
ALTER TABLE public.shipping_fees ADD COLUMN customer_stock_reserved boolean NOT NULL DEFAULT false;

-- Keep historical rows unchanged. Only explicitly added stock uses the new flow.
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

  INSERT INTO public.buying_list AS item
    (shop_id, batch_id, batch_product_id, product_id, requested_qty, stock_requested_qty, source)
  VALUES (p_shop_id, p_batch_id, v_batch_product, p_product_id, p_quantity, p_quantity, 'shop')
  ON CONFLICT (batch_id, batch_product_id) DO UPDATE
    SET requested_qty = item.requested_qty + EXCLUDED.requested_qty,
        stock_requested_qty = item.stock_requested_qty + EXCLUDED.stock_requested_qty
  WHERE item.shop_id = p_shop_id AND item.status = 'pending' AND NOT item.moved_to_arrivals
  RETURNING id INTO v_item;
  IF v_item IS NULL THEN RAISE EXCEPTION 'You can only add stock to a pending item that has not been sent to Arrivals.'; END IF;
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
      AND b.batch_product_id = NEW.batch_product_id AND b.stock_requested_qty > 0
  ) THEN
    SELECT COALESCE(sum(oi.quantity), 0)::integer INTO NEW.customer_requested_qty
    FROM public.order_items oi JOIN public.orders o ON o.id = oi.order_id AND o.shop_id = oi.shop_id
    WHERE oi.shop_id = NEW.shop_id AND o.batch_id = NEW.batch_id AND oi.batch_product_id = NEW.batch_product_id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_arrivals_snapshot_customer_demand
BEFORE INSERT ON public.arrival_items FOR EACH ROW
EXECUTE FUNCTION public.snapshot_arrival_customer_demand();

-- For new split arrivals, only received units exceeding customer demand enter
-- sellable stock. Customers' units never enter that balance.
CREATE OR REPLACE FUNCTION public.apply_split_arrival_stock()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_delta integer;
BEGIN
  NEW.customer_requested_qty := OLD.customer_requested_qty;
  IF OLD.customer_requested_qty IS NULL THEN RETURN NEW; END IF;
  IF OLD.status = 'sent_to_shipping' AND NEW.status <> OLD.status THEN
    RAISE EXCEPTION 'Cannot undo this arrival after it was sent to Shipping.';
  END IF;
  IF NEW.status = 'sent_to_shipping' AND OLD.status <> NEW.status
    AND (SELECT COALESCE(sum(f.quantity), 0) FROM public.shipping_fees f
         WHERE f.shop_id = OLD.shop_id AND f.batch_id = OLD.batch_id
           AND f.product_id = OLD.product_id AND f.client_id IS NOT NULL)
        > least(OLD.customer_requested_qty, NEW.confirmed_qty) THEN
    RAISE EXCEPTION 'Customer shipping quantities exceed the confirmed customer units.';
  END IF;

  v_delta := greatest(0, NEW.confirmed_qty - OLD.customer_requested_qty)
           - greatest(0, OLD.confirmed_qty - OLD.customer_requested_qty);
  IF v_delta <> 0 THEN
    UPDATE public.products SET stock = stock + v_delta
    WHERE shop_id = OLD.shop_id AND id = OLD.product_id AND stock + v_delta >= 0;
    IF NOT FOUND THEN RAISE EXCEPTION 'Cannot change confirmation: the shop stock is no longer available.'; END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_apply_split_arrival_stock
BEFORE UPDATE ON public.arrival_items FOR EACH ROW
EXECUTE FUNCTION public.apply_split_arrival_stock();

-- The legacy Shipping RPCs also create placeholder fee rows for products with
-- no buyer. Suppress those for explicit shop-stock purchases only.
CREATE OR REPLACE FUNCTION public.skip_shop_stock_shipping_fee()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  NEW.customer_stock_reserved := EXISTS (
    SELECT 1 FROM public.arrival_items a WHERE a.shop_id = NEW.shop_id
      AND a.batch_id = NEW.batch_id AND a.product_id = NEW.product_id AND a.customer_requested_qty IS NOT NULL
  );
  IF NEW.client_id IS NULL AND NEW.customer_stock_reserved THEN RETURN NULL; END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_skip_shop_stock_shipping_fee
BEFORE INSERT ON public.shipping_fees FOR EACH ROW
EXECUTE FUNCTION public.skip_shop_stock_shipping_fee();

COMMIT;
NOTIFY pgrst, 'reload schema';
