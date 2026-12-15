# Google My Maps Import Guide

This export stays inside Google My Maps' hard limits:
- **Layers:** 10 church layers — limit is **10**
- **Max rows per layer:** 1599 — limit is **2,000**
- **Total map features:** 2,614 — limit is **10,000**
- **CSV data cells:** 13,070 (2614 × 5) — limit is **20,000**

## Option A: Pre-Styled KML Import (Preserves Pin Colors)
Google My Maps only preserves custom KML pin colors when importing into an **empty** layer (not via "Reimport and merge"). Use the layer template first, clear the placeholders, then import each layer's KML:
1. Go to [Google My Maps](https://www.google.com/maps/d/) and click **Create a new map**, then name it **NAPARC Churches**.
2. On the initial empty layer, click **Import** and upload `dist/google_my_maps/layers_template.kml`. This creates all 10 named layers.
3. In each layer, delete the `[Placeholder - delete]` item(s) so every layer is empty again.
4. Click **Import** inside each now-empty layer and upload its matching file from `dist/google_my_maps/kml/`:
- `pca.kml` -> **PCA** (1599 churches)
- `opc.kml` -> **OPC** (339 churches)
- `arpc.kml` -> **ARPC** (267 churches)
- `urcna.kml` -> **URCNA** (141 churches)
- `rpcna.kml` -> **RPCNA** (91 churches)
- `canrc_amerrc.kml` -> **CanRC / AmerRC** (75 churches)
- `rcus.kml` -> **RCUS** (55 churches)
- `frcna_hrc.kml` -> **FRCNA / HRC** (35 churches)
- `presrc.kml` -> **PresRC** (7 churches)
- `erq.kml` -> **ERQ** (5 churches)

## Option B: CSV Layers + "Style by Data Column"
If you prefer spreadsheets, import each file from `dist/google_my_maps/csv/` into an empty layer, choose **Address** for location and **Name** for title, then click **Uniform style -> Group places by -> Style by data column: `Denomination`**:
- `pca.csv` — **PCA** (1599 churches)
- `opc.csv` — **OPC** (339 churches)
- `arpc.csv` — **ARPC** (267 churches)
- `urcna.csv` — **URCNA** (141 churches)
- `rpcna.csv` — **RPCNA** (91 churches)
- `canrc_amerrc.csv` — **CanRC / AmerRC** (75 churches)
- `rcus.csv` — **RCUS** (55 churches)
- `frcna_hrc.csv` — **FRCNA / HRC** (35 churches)
- `presrc.csv` — **PresRC** (7 churches)
- `erq.csv` — **ERQ** (5 churches)

## Share the New Map Link
Click **Share** -> enable **Anyone with this link can view** -> copy the link for NAPARC.
