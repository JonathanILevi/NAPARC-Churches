# Church Directory Data

Human-readable canonical records and machine-readable history for [NAPARC](https://www.naparc.org/) and affiliated congregations.

## Files

- `denominations.yaml` — Registry of all 13 official NAPARC denominations (`ARPC`, `CanRC`, `ERQ`, `FRCNA`, `HRC`, `KAPC`, `KPCA`, `OPC`, `PCA`, `PresRC`, `RCUS`, `RPCNA`, `URCNA`) plus `AmerRC`, including map pin colors (`#RRGGBB`) and official directory URLs.
- `churches/<denom>.yaml` — One YAML file per denomination, sorted stably by `id`.
- `changelog.jsonl` — Append-only JSON Lines log of every approved change, used to generate [../CHANGELOG.md](../CHANGELOG.md).
- `staged/` — Temporary pending updates waiting for review (gitignored).

## Church Record Fields

Each congregation entry in `churches/<denom>.yaml` may include:

- `id` — Stable unique identifier (e.g., `opc-calvary-orthodox-presbyterian-church-middletown-pa`)
- `name`, `denomination`, `presbytery`
- `worship_address`, `mailing_address`
- `latitude`, `longitude`
- `phone`, `email`, `website`
- `status` (`active`, `closed`, or `unverified`)
- `source`, `last_verified`, `notes`
