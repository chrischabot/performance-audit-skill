CREATE TABLE orders (
  id bigint PRIMARY KEY,
  customer_id bigint NOT NULL,
  placed_at timestamptz NOT NULL,
  total numeric NOT NULL
);
CREATE INDEX orders_customer_placed ON orders (customer_id, placed_at DESC);

CREATE TABLE order_items (
  order_id bigint NOT NULL REFERENCES orders (id),
  sku text NOT NULL,
  quantity int NOT NULL,
  price numeric NOT NULL
);
CREATE INDEX order_items_order ON order_items (order_id);

CREATE TABLE products (
  id bigint PRIMARY KEY,
  price numeric NOT NULL
);
