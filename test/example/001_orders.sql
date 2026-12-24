create table customers (
  id bigint generated always as identity primary key,
  email text not null unique
);
create table orders (
  id bigint generated always as identity primary key,
  customer_id bigint not null references customers (id),
  total_cents integer not null check (total_cents >= 0),
  note text,
  created_at timestamptz not null default now()
);
