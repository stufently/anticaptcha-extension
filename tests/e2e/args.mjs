// Аргументы прогона. Playwright применяет --output раньше globalSetup и сразу очищает указанный
// каталог, поэтому чужой путь отвергается до запуска раннера, а не проверкой после него.
//
// Первый рубеж — закрытый список в обёртке tools/e2e.mjs. Второй — playwright.config.mjs: раннер
// читает конфиг до очистки, и прямой `npx playwright test --output …` останавливается там же.

const FILTER = /^(?:tests\/e2e\/)?\w[\w-]*(?:\.spec\.mjs)?(?::\d+){0,2}$/;
const OPTION = /^(--?[\w-]+)(?:=([\s\S]*))?$/;
const ANY = /[\s\S]/;
// Флаг → каким обязано быть значение; null — значения нет. Репортёры только те, что в файлы не пишут.
const ALLOWED = new Map([
  ['--list', null], ['-x', null],
  ['-g', ANY], ['--grep', ANY], ['-G', ANY], ['--grep-invert', ANY],
  ['--max-failures', /^\d{1,3}$/], ['--reporter', /^(?:list|line|dot)$/],
]);
const LONG = { '-g': '--grep', '-G': '--grep-invert' };
// Куда ещё раннер пишет или что удаляет по адресу из командной строки.
const WRITES_ELSEWHERE = /^--(?:output|last-failed-file)(?:=|$)/;

/**
 * Аргументы, которые можно передать раннеру, или исключение. Флаг со значением уходит одним словом:
 * «-g --output=x» не должно стать двумя флагами. Сам аргумент в сообщение не попадает.
 */
export function allowedArgs(argv) {
  const safe = [];
  const rest = [...argv];
  while (rest.length) {
    const position = argv.length - rest.length + 1;
    const refuse = () => new Error(`аргумент №${position} не разрешён. Можно: ${[...ALLOWED.keys()].join(', ')} `
      + 'и имя сценария');
    const arg = rest.shift();
    const [, name, inline] = OPTION.exec(arg) ?? [];
    if (name === undefined) {
      if (!FILTER.test(arg)) throw refuse();
      safe.push(arg);
      continue;
    }
    if (!ALLOWED.has(name)) throw refuse();
    const shape = ALLOWED.get(name);
    if (shape === null) {
      if (inline !== undefined) throw refuse();
      safe.push(name);
      continue;
    }
    const value = inline ?? rest.shift();
    if (value === undefined || !shape.test(value)) throw refuse();
    safe.push(`${LONG[name] ?? name}=${value}`);
  }
  return safe;
}

/** Для конфига: раннер запущен напрямую, и его аргументы обёртка не видела. */
export function assertOutputNotOverridden(argv) {
  if (argv.some(arg => WRITES_ELSEWHERE.test(arg))) {
    throw new Error('Отчёты e2e лежат только в каталоге прогона: уберите --output и --last-failed-file');
  }
}
