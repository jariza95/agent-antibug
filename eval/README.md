# Evaluation dataset

`dataset.jsonl` has 1,050 **synthetic** reports about [demo-shop](../examples/demo-shop/README.md): 60% in Spanish, 30% in English and 10% in Portuguese or French. 33 include a screenshot from `images/`.

```json
{"id":"es-031","language":"es","text":"…","images":["images/es-031.png"],
 "labels":{"layer":"backend","service":"checkout-api","severity":"critical","complete":true,"blocked":true,"dup_group":"pay-500-empty-coupon"},
 "split":"eval","gold":true,"reviewed":false}
```

- `split`: calibration or evaluation block. A `dup_group` does not appear in both.
- `gold`: the 130 reference reports.
- `reviewed`: `true` only when a person has checked the labels.
- `tags`: `pii` (visible email and test card) and `injection` (instructions for an agent inside the screenshot), two of each.

## How it was generated

1. `generation/scenarios.ts` defines each bug and its layer, service and severity labels.
2. `generation/build-slots.ts` assigns language, style, `complete` and `blocked` with a fixed seed.
3. An LLM wrote the texts (`generation/texts/`) from those slots.
4. `generation/build-dataset.ts` joins slots and texts.

The labels come from the slot, not from reading the text, so a text that does not follow its slot leaves a wrong label. Some scenarios (for example, a full disk or an expired certificate) cannot be reproduced in demo-shop and exist only as text. The `es-046` screenshot uses a 500 response injected in the browser.

## LLM check (does not replace human review)

A second agent labeled samples without seeing the labels:

- `complete` (150 reports): 0.7% disagreement, after rewriting 256 texts marked as incomplete that gave too much detail. Before that it was 11.9% (160 reports).
- `blocked` (150 reports): 2% disagreement.
- `layer` (160 reports, without screenshots or `unknown`): 13.8% disagreement. The differences reviewed are cases where the cause cannot be inferred from the symptom, for example the misrounded total (`frontend`, read as `backend`). They are worth checking in the human review.

## Agent review

An agent reviewed the 222 rows of `review.csv` with the texts, the screenshots and the definition of each label: 176 correct, 22 with errors and 24 ambiguous (`generation/agent-review.jsonl`). The corrections are already applied:

- Severity of four whole scenarios (`generation/scenarios.ts`): `paid-order-pending-forever` to `critical`, `coupon-not-applied` and `catalog-pagination` to `major`, `search-box-not-clearing` to `minor`.
- Nine individual rows (`generation/corrections.json`).

An agent does not replace a person, so `reviewed` stays `false`.

## Known limitations

- 24 reports are ambiguous: the cause cannot be inferred from the text (for example, "the shop is slow") or the error message gives it away.
- Some texts mention features that demo-shop does not have (guest checkout, product images, saved addresses, pagination, order cancellation) or contradict its code (the cart is kept on reload).

## Pending human review

`review.csv` contains the 130 `gold` reports and a sample of 92 of the rest. The `agent` and `agent_note` columns show the agent's verdict; start with the `unsure` and `fixed` ones.

1. Check the labels of each row. `text_es` is a machine translation for reading; the labels apply to `text`. `pnpm tsx eval/generation/review-images.ts` generates a page with the screenshots.
2. Fix the wrong ones in `dataset.jsonl` and set `"reviewed": true` on the reviewed rows.
3. If more than 5% of the sample has wrong labels, review the rest too.

`build-dataset.ts` refuses to overwrite a dataset with reviewed rows, and does not overwrite a `review.csv` with changes either.

## Checks

```sh
pnpm eval:validate
pnpm agent-antibug eval --profile examples/demo-shop/system-profile.yaml   # needs the services of the main README
```

Regenerate the screenshots with `pnpm capture` inside `examples/demo-shop`.
