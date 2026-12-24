insert into customers (email) select 'customer' || g || '@example.com' from generate_series(1, 50) g;
insert into orders (customer_id, total_cents, note)
select 1 + g % 50, g * 100, 'note ' || g from generate_series(1, 500) g;
