# Church Directory Data

Human-readable and machine-compiled records of [NAPARC](https://www.naparc.org/) congregations.

## Files

- `denominations.yaml` — Registry of all 13 official NAPARC denominations (`ARPC`, `CanRC`, `ERQ`, `FRCNA`, `HRC`, `KAPC`, `KPCA`, `OPC`, `PCA`, `PresRC`, `RCUS`, `RPCNA`, `URCNA`), including map pin colors and official directory URLs.
- `churches/<denom>.yaml` — One YAML file per denomination, sorted stably by `id`.
- `changelog.jsonl` — Append-only JSON Lines log of every approved change, used to generate [../CHANGELOG.md](../CHANGELOG.md).
- `staged/` — Temporary pending updates waiting for review (gitignored).

## Church Record Fields

Each congregation entry in `churches/<denom>.yaml` may include:

- `id` — Stable unique identifier (e.g., `opc-calvary-orthodox-presbyterian-church-middletown-pa`)
- `name`, `denomination`, `presbytery`
- `worship_address`, `mailing_address`
- `latitude`, `longitude`
- `phone`, `email`, `website`, `google_place_id`, `google_maps_url`
- `status` (`active`, `closed`, or `unverified`)
- `source`, `last_verified`, `notes`
