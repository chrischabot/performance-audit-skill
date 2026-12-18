# Performance optimisation report

- **Batches:** 3 planned, 3 recorded: 1 kept, 1 reverted, 1 deferred, 0 superseded
- **Regression guards added:** 1

## Kept (1)

| Batch | Check | Files | Metric | Before | After | Change | Guard |
|-------|-------|-------|--------|--------|-------|--------|-------|
| `a001` | 2.2 | `src/catalog.js`, `test/catalog.test.js` | dedupe | <time> ms | <time> ms | <change> | test/catalog.test.js |

### `a001` (2.2): P-d0c3f2b749

- **Measured:** dedupe <before> -> <after> ms (<change>) from 6 and 6 sample(s), measured by run-bench.cjs
- **Command:** `"<node>" "<out>/bench.cjs" "<out>/repo"` (20,000 distinct rows)
- **Correctness:** passed (`node --test test/catalog.test.js`)
- **Regression guard:** added at `test/catalog.test.js`: order and first-wins behaviour
- **Undo:** `git apply -R "<out>/apply/patches/a001.patch"`
- **Decision:** Linear instead of quadratic

## Reverted (1)

- `a002` (10.1): The join returned items in another order

## Deferred (1)

- `a003` (9.3): The owner has to choose the cache size
