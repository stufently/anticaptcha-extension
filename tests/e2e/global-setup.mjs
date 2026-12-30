import { cp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { BAKED_PATH } from '../../src/shared/constants.js';
import { packageSnapshot, snapshotPackage } from './firefox.mjs';
import { assertTreeClean, inside, openRunDir, ROOT } from './paths.mjs';

// Каталог уже заведён загрузкой конфига, убирает его выход процесса (paths.mjs): teardown не нужен.
export default async function globalSetup({ projects }) {
  assertTreeClean();
  const { dir, dist } = openRunDir();
  if (!projects.every(({ outputDir }) => inside(dir, outputDir))) {
    throw new Error('Отчёты e2e обязаны лежать в каталоге прогона: уберите --output');
  }
  // Снимок: параллельный npm run build удаляет dist и не должен ломать прогон на середине.
  await cp(join(ROOT, 'dist/chrome'), dist, { recursive: true });
  // В сборку мог попасть локальный конфиг с ключом: каждый тест вписывает свой.
  await rm(join(dist, BAKED_PATH), { force: true });
  await snapshotPackage(packageSnapshot(dir)); // то же для Firefox
}
