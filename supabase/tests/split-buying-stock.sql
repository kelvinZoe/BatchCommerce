-- Run only against a disposable database populated by the demo seed.
-- For this fixture use shop slug local-qa and an active owner.
BEGIN;
DO $$
DECLARE
  s uuid; owner_id uuid;
  b bigint; bp bigint; p bigint; a bigint; initial integer;
  stock_product bigint; stock_bp bigint; stock_arrival bigint;
BEGIN
  SELECT sh.id, m.auth_user_id INTO STRICT s, owner_id
  FROM shops sh JOIN shop_memberships m ON m.shop_id=sh.id
  WHERE sh.slug='local-qa' AND m.is_owner AND m.is_active;
  PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',owner_id)::text,true);
  UPDATE batches SET status='closed', arrivals_sent=true
  WHERE shop_id=s AND name='[BC QA v1] Open Orders' RETURNING id INTO STRICT b;
  SELECT id, product_id INTO STRICT bp,p FROM batch_products WHERE batch_id=b ORDER BY id LIMIT 1;
  SELECT stock INTO STRICT initial FROM products WHERE id=p;
  INSERT INTO buying_list(shop_id,batch_id,batch_product_id,product_id,requested_qty,ordered_qty)
  VALUES(s,b,bp,p,3,8);
  BEGIN
    PERFORM add_buying_list_stock(s,b,p,5);
    RAISE EXCEPTION 'Expected duplicate stock addition to be rejected' USING ERRCODE='P0002';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'This product is already on the buying list.%' THEN RAISE; END IF;
  END;
  IF NOT EXISTS(SELECT 1 FROM buying_list WHERE batch_product_id=bp AND requested_qty=3
                 AND ordered_qty=8 AND stock_requested_qty=0)
    THEN RAISE EXCEPTION 'Order changed customer demand'; END IF;
  INSERT INTO arrival_items(shop_id,batch_id,batch_product_id,product_id,requested_qty) VALUES(s,b,bp,p,8) RETURNING id INTO a;
  IF (SELECT customer_requested_qty FROM arrival_items WHERE id=a) IS DISTINCT FROM 3
    THEN RAISE EXCEPTION 'Customer demand snapshot wrong'; END IF;
  UPDATE arrival_items SET confirmed_qty=2,received_qty=2,status='confirmed' WHERE id=a;
  IF (SELECT stock FROM products WHERE id=p) <> initial THEN RAISE EXCEPTION 'Shortage entered stock'; END IF;
  BEGIN
    PERFORM send_confirmed_arrival_item_to_shipping(s,a);
    RAISE EXCEPTION 'Expected over-allocation rejection' USING ERRCODE='P0002';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'Customer shipping quantities exceed%' THEN RAISE; END IF;
  END;
  UPDATE arrival_items SET confirmed_qty=5,received_qty=5 WHERE id=a;
  IF (SELECT stock FROM products WHERE id=p) <> initial+2 THEN RAISE EXCEPTION 'Shop stock wrong'; END IF;
  UPDATE arrival_items SET confirmed_qty=0,received_qty=0,status='pending' WHERE id=a;
  IF (SELECT stock FROM products WHERE id=p) <> initial THEN RAISE EXCEPTION 'Undo stock wrong'; END IF;
  UPDATE arrival_items SET confirmed_qty=5,received_qty=5,status='confirmed' WHERE id=a;
  IF send_confirmed_arrival_item_to_shipping(s,a) IS DISTINCT FROM true THEN RAISE EXCEPTION 'Handoff failed'; END IF;
  IF NOT EXISTS(SELECT 1 FROM shipping_fees WHERE batch_id=b AND product_id=p AND quantity=3 AND customer_stock_reserved AND client_id IS NOT NULL)
    THEN RAISE EXCEPTION 'Shipping split wrong'; END IF;

  INSERT INTO products(shop_id,name) VALUES(s,'Stock only regression') RETURNING id INTO stock_product;
  PERFORM add_buying_list_stock(s,b,stock_product,4);
  SELECT batch_product_id INTO STRICT stock_bp FROM buying_list WHERE batch_id=b AND product_id=stock_product;
  INSERT INTO arrival_items(shop_id,batch_id,batch_product_id,product_id,requested_qty)
  VALUES(s,b,stock_bp,stock_product,4) RETURNING id INTO stock_arrival;
  UPDATE arrival_items SET confirmed_qty=2,received_qty=2,status='confirmed' WHERE id=stock_arrival;
  IF (SELECT stock FROM products WHERE id=stock_product) <> 2 THEN RAISE EXCEPTION 'Stock-only count wrong'; END IF;
  IF send_confirmed_arrivals_to_shipping(s,'[BC QA v1] Open Orders') IS DISTINCT FROM true THEN RAISE EXCEPTION 'Batch handoff failed'; END IF;
  IF EXISTS(SELECT 1 FROM shipping_fees WHERE batch_id=b AND product_id=stock_product)
    THEN RAISE EXCEPTION 'Stock-only units entered Shipping'; END IF;
END;
$$;
ROLLBACK;
