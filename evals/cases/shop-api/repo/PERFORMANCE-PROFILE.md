# Performance profile

## Workloads

- WL1: `GET /customers/:id/orders` serves 400 requests/s at peak. A customer has 40 orders at the median and 2,000 at p99.
- WL2: `POST /catalog/dedupe` runs for every supplier upload, about 60 an hour. An upload has 5,000 to 80,000 rows.
- WL3: `GET /products/:id/price` serves 2,500 requests/s. There are 3 million product IDs.

## Budgets

- B1: p99 of the order list is under 250 ms.
- B2: one process stays under 512 MB of memory for a week.
