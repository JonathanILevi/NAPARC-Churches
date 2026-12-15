# NAPARC Churches

[NAPARC Churches Map on Google Maps](https://www.google.com/maps/d/u/2/edit?mid=1EWy3yt1aqqZnbSdG5c6CELuIS4V_irY&usp=sharing)

A directory and map dataset for congregations belonging to [NAPARC](https://www.naparc.org/) (North American Presbyterian and Reformed Council) member denominations.

This repository separates the **source church data** from **map exports** so congregations can be verified against denomination websites, reviewed with a clear change history, and exported cleanly for Google My Maps and other formats.

## Structure

- [data/](data/) — Canonical church records, denomination metadata, and audit history.
- [tools/](tools/) — Directory management tools for syncing, verifying websites, reviewing changes, and exporting maps.
- [dist/](dist/) — Generated map exports (Google My Maps KML/CSV layers, full CSV, and GeoJSON.)
- [CHANGELOG.md](CHANGELOG.md) — Human-readable record of directory updates.

## Getting Started

To inspect, update, or export the church directory, move into `tools/` and follow [tools/README.md](tools/README.md).
