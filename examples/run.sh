#!/usr/bin/env bash
# Запуск примера в одноразовом контейнере:
#   bash examples/run.sh [--offline] <образ> <команда...>
#
# /tmp контейнера — tmpfs: копия расширения с ключом, профили и временные файлы живут в памяти и
# исчезают вместе с контейнером, даже если скрипт примера убит SIGKILL и убрать за собой не успел.
# Лимит времени стоит внутри контейнера, поэтому действует и тогда, когда убит сам run.sh.
#
# --offline — сеть отключена, CDN провайдера капчи не загрузится.
# AC_EXAMPLE_DIST=<каталог> — взять сборку оттуда, а не из dist/.
set -euo pipefail

LIMIT_S=480 # больше собственных лимитов любого примера
KILL_AFTER_S=10
TMP_SIZE=2g
SHM_SIZE=1g

network=bridge
if [[ ${1:-} == --offline ]]; then
  network=none
  shift
fi
if (($# < 2)); then
  echo 'Использование: bash examples/run.sh [--offline] <образ> <команда...>' >&2
  exit 2
fi
image=$1
shift

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
name="ac-example-$$-$RANDOM"
options=(
  --rm --init --name "$name" --network "$network" --shm-size "$SHM_SIZE"
  --tmpfs "/tmp:rw,mode=1777,size=$TMP_SIZE"
  --user "$(id -u):$(id -g)" -e HOME=/tmp
  # Без значений: они не попадают в аргументы процесса docker. Не заданы — не передаются.
  -e ANTICAPTCHA_URL -e ANTICAPTCHA_KEY -e AC_EXAMPLE_DEBUG
  -v "$root:/work:ro"
)
if [[ -n ${AC_EXAMPLE_DIST:-} ]]; then
  options+=(-v "$(cd "$AC_EXAMPLE_DIST" && pwd):/dist:ro" -e AC_EXAMPLE_DIST=/dist)
fi

# Контейнер, который уже удалился сам (--rm), — не ошибка.
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

# В фоне: иначе bash обработает сигнал, только когда docker run закончится.
docker run "${options[@]}" "$image" timeout -k "$KILL_AFTER_S" "$LIMIT_S" "$@" &
wait "$!"
