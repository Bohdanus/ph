# Editable layers and topology projection

The [flat migration](../../src/engine/compositor/topology/migrate.ts) produces a render projection for reference evaluation. Keep the [editable layer record](../../src/contexts/layer-types.ts) authoritative. A projection cannot reconstruct that record and must never replace it in history or persistence.

| Layer field        | Classification      | Projection behavior                                                                   |
| ------------------ | ------------------- | ------------------------------------------------------------------------------------- |
| id                 | Identity            | Record key must match; used as leaf and content ID.                                   |
| name               | Editable metadata   | Retained on the layer only.                                                           |
| isBedrock          | Editable protection | Retained on the layer only.                                                           |
| tmpCanvas          | Runtime cache       | Never serialized or projected.                                                        |
| bitmap             | Runtime raster      | Never copied into the topology; caller supplies the materialized content reference.   |
| visible            | Render property     | Copied to the leaf.                                                                   |
| opacity            | Render property     | Copied to the leaf.                                                                   |
| fillOpacity        | Render property     | Copied as fill, defaulting to 1 for older records.                                    |
| locked             | Editable protection | Retained on the layer only.                                                           |
| blendMode          | Render property     | Copied and validated against the topology vocabulary.                                 |
| order              | Render property     | Stable sorting produces consecutive root ranks, preserving enumeration order on ties. |
| pos                | Editable geometry   | Used for placement when there is no baked presentation.                               |
| presentationBounds | Derived geometry    | Used instead of pos for baked presentation placement.                                 |
| source             | Editable provenance | Retained on the layer; the projection does not recreate source data.                  |
| operations         | Editable operations | Retained on the layer. Enabled operations require a baked presentation.               |
| lastHistoryId      | History metadata    | Retained on the layer only.                                                           |

## Integration boundary

[`materializeLayer`](../../src/contexts/materialization.ts) materializes a durable replay layer through the asset registry and returns a leased bitmap and bounds. Its result has no topology content revision. The migration's contentOf callback is caller supplied and is not a production revision authority. A future adapter must bind the materialized pixels, dimensions and revision to the same document snapshot, retain the lease while reading, and release it on success or failure. Do not infer a revision from a layer ID or from bitmap identity. Establish the revision owner and invalidation protocol with the durable replay and asset registry owners before activation.

Migration refuses unbaked enabled operations, empty bounds, scaled rasters and invalid topology geometry. The [snapshot pinning boundary](../../src/engine/compositor/topology/evaluate.ts) checks exact content revisions and sizes and copies the pixels. A mismatch refuses the snapshot, including for hidden layers. Use `pinBudgetBytes` to bound aggregate copied content, and account separately for already leased materialization, staging, output and evaluator scratch. The caller must also reject a document generation change between materialization and publication. Leave the existing renderer available on refusal; never publish partial projections or mutate editable records as a fallback.

Before integrating with PEWORK-114, resolve the prerequisites tracked in PEWORK-101, PEWORK-94 and PEWORK-103. Add a production adapter with explicit generation ownership, lifetime management and stale-result tests, and verify parity against the legacy renderer. The projection remains a reference until those dependencies and the activation decision are resolved.
