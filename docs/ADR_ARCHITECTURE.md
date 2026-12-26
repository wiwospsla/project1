# ADR: Core architecture decisions

Status: accepted. Scope: how state is owned, compressed, viewed, and connected.

## 1. Single Writer owns canonical state

Decision: one writer path (event log plus the SQLite store behind the server) owns canonical world state. Panels, LLM output, and loops submit events or proposals. They never write canonical state directly.
Consequence: replay is deterministic and a world hash can be checked across restarts. Cost: all mutations go through one choke point.

## 2. H-JEPA style 3-layer topology compression, no 6th ledger

Decision: the hierarchy is a compressed view derived from the existing canonical ledgers (`encodeHierarchy` over the sim and OC graph). It holds no authoritative data of its own.
Consequence: no extra ledger to keep in sync, and the hierarchy can be rebuilt at any time. Cost: it is recomputed from canonical state, not stored.

## 3. POV-relative lossless functionalization and umwelt isolation

Decision: facts stay lossless in canonical state. A viewer sees them through a POV-relative functional proxy, filtered by umwelt (`filterByUmwelt`: perceived ids, knowledge cutoff, secret facts need explicit perception). Invalid umwelt fails closed to an empty view.
Consequence: no information is destroyed for one viewer's sake, and secrets do not leak by default. Decode paths are read-only and checked against mutation (`DECODE_MUTATED_SIM`).

## 4. Standalone Iceberg and NLE loops, joined by cube-contract adapters

Decision: the Iceberg loop and the NLE loop each run standalone. They communicate only through adapters that speak the cube contract, not through shared internals.
Consequence: each loop is testable alone and replaceable. Cost: adapter code at each boundary.

## 5. Honest boundary: deterministic JS hybrid kernel vs trained neural JEPA

Decision: the current kernel is deterministic JavaScript (rules, graphs, residual thresholds, wake routing). It is JEPA-inspired in structure only. No neural network is trained or run here.
Consequence: results are reproducible and auditable. Claims about learned representations are out of scope until a trained model exists. Any future model plugs in as a proposer behind the Single Writer, not as an owner of state.
