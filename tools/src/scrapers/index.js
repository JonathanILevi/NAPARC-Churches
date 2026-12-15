/**
 * Registry of custom per-denomination directory scrapers.
 */

import * as arpc from './arpc.js';
import * as canrc from './canrc.js';
import * as erq from './erq.js';
import * as frcna from './frcna.js';
import * as hrc from './hrc.js';
import * as kapc from './kapc.js';
import * as kpca from './kpca.js';
import * as opc from './opc.js';
import * as pca from './pca.js';
import * as presrc from './presrc.js';
import * as rcus from './rcus.js';
import * as rpcna from './rpcna.js';
import * as urcna from './urcna.js';

export const SCRAPERS = {
  ARPC: arpc,
  CanRC: canrc,
  ERQ: erq,
  FRCNA: frcna,
  HRC: hrc,
  KAPC: kapc,
  KPCA: kpca,
  OPC: opc,
  PCA: pca,
  PresRC: presrc,
  RCUS: rcus,
  RPCNA: rpcna,
  URCNA: urcna,
};

export function resolveDenomAcronym(raw) {
  const key = Object.keys(SCRAPERS).find((k) => k.toUpperCase() === String(raw || '').trim().toUpperCase());
  if (!key) throw new Error(`Unknown denomination "${raw}". Available: ${Object.keys(SCRAPERS).sort().join(', ')}`);
  return key;
}

export async function scrapeDirectory(denom, opts = {}) {
  const canon = resolveDenomAcronym(denom);
  return SCRAPERS[canon].scrape(opts);
}
