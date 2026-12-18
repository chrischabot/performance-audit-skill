# Performance optimisation report

- **Batches:** 3 planned, 3 recorded: 1 kept, 1 reverted, 1 deferred, 0 superseded
- **Findings fixed:** 1
- **Regression guards added:** 0

## Measured with all batches together

These numbers belong to all changes as a whole. How much each batch adds is not known, and some changes may add nothing.

| Benchmark | Metric | Before | After | Change | Result |
|-----------|--------|--------|-------|--------|--------|
| upload | dedupe | <time> ms | <time> ms | <change> | improved |

## Kept (1)

An undo command works until a later change touches the same lines. Try it with `--check` first.

| Batch | Check | Files | Metric | Before | After | Change | Guard |
|-------|-------|-------|--------|--------|-------|--------|-------|
| `a001` | 2.2 | `src/catalog.js`, `test/catalog.test.js` | with the others |  |  | see above | none |

### `a001` (2.2): P-d0c3f2b749

- **Correctness:** passed (`node --check src/orders.js && node --test test/catalog.test.js`)
- **Undo:** `git apply -R "<out>/apply/patches/a001.patch"`
- **Decision:** 1 of 1 findings fixed

## Reverted (1)

- `a002` (10.1): It did not load

## Deferred (1)

- `a003` (9.3): 0 of 1 findings fixed; P-a007dc4035: The owner has to choose the cache size
