import { cp, rm } from 'node:fs/promises';
import { DIST_SNAPSHOT, TMP } from './helpers.mjs';

export default async function globalSetup() {
  await rm(TMP, { recursive: true, force: true });
  // Снимок: параллельный npm run build удаляет dist и не должен ломать прогон на середине.
  await cp('dist/chrome', DIST_SNAPSHOT, { recursive: true });
  return () => rm(TMP, { recursive: true, force: true });
}
