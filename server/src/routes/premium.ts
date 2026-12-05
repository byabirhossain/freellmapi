import { Router } from 'express';
import type { Request, Response } from 'express';
import { getSetting } from '../db/index.js';
import {
  SETTING_LICENSE_KEY,
  getCachedLicenseStatus,
  getSyncState,
  refreshLicenseStatus,
  syncCatalog,
} from '../services/catalog-sync.js';

export const premiumRouter = Router();

function maskKey(key: string): string {
  if (key.length <= 10) return key;
  return `${key.slice(0, 7)}…${key.slice(-4)}`;
}

function statusPayload() {
  const key = getSetting(SETTING_LICENSE_KEY);
  return {
    hasKey: Boolean(key),
    maskedKey: key ? maskKey(key) : null,
    license: getCachedLicenseStatus(),
    catalog: getSyncState(),
  };
}

/** GET /api/catalog — catalog sync status. */
premiumRouter.get('/', (_req: Request, res: Response) => {
  res.json(statusPayload());
});

/** POST /api/catalog/sync — manual "check for updates now". */
premiumRouter.post('/sync', async (_req: Request, res: Response) => {
  await refreshLicenseStatus();
  const sync = await syncCatalog(true);
  res.json({ ...statusPayload(), sync });
});

