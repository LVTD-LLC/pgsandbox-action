alter table orders drop column note;
alter table orders add column shipped_at timestamptz;
create index orders_created_at on orders (created_at);
