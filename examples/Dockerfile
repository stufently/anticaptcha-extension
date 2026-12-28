# Образ для запуска примеров: браузеры, драйверы и пакеты, без кода расширения.
# Репозиторий монтируется при запуске (examples/README.md), контекст сборки — examples/.
#
#   docker build --target base     -t anticaptcha-examples examples/
#   docker build --target camoufox -t anticaptcha-examples:camoufox examples/
#
# Что проверяется при сборке: пакеты Python и Node — хешами из lock-файлов, geckodriver,
# ChromeDriver, Firefox и Camoucat — суммами ниже, сам Python — суммой, записанной в uv.
# Чем это не защищено: базовые образы закреплены тегом, а не дайджестом. Google не публикует суммы
# ChromeDriver, поэтому его сумма снята с архива 2026-12-27: она ловит подмену после этой даты,
# но не до неё.

FROM ghcr.io/astral-sh/uv:0.14.0 AS uv

# Версия образа обязана совпадать с playwright в package.json: ревизии браузеров привязаны к пакету.
FROM mcr.microsoft.com/playwright:v1.66.1-jammy AS base

# На этой версии прогнаны все примеры. Меняете — пересоберите lock-файлы и повторите прогон.
ARG PYTHON_VERSION=3.14.11
# Драйвер обязан совпадать с Chromium образа: chromium-1260 = 161.0.8219.4.
ARG CHROMEDRIVER_VERSION=161.0.8219.4
ARG CHROMEDRIVER_SHA256=0dcc579eb4934ce337f59ebb9c247f4b0235d6d3bfbd2c2d579e4028e62a0dbe
ARG GECKODRIVER_VERSION=0.37.1
ARG GECKODRIVER_SHA256=e815130ea95983e162ae91843b48d3a3ce991735635fce83a647afde21e09f7e
# Сумма — из SHA256SUMS этого релиза на archive.mozilla.org.
ARG FIREFOX_VERSION=162.0.2
ARG FIREFOX_SHA256=3d49013a713e8b3d17782bfc691fc1990f8a29b95c6548b6916b9c7a15106a31

COPY --from=uv /uv /usr/local/bin/uv
ENV UV_PYTHON_INSTALL_DIR=/opt/python PATH=/opt/venv/bin:$PATH PYTHONDONTWRITEBYTECODE=1

COPY requirements.lock /opt/requirements.lock
RUN uv venv --python "$PYTHON_VERSION" /opt/venv \
 && uv pip install --python /opt/venv/bin/python --no-cache --only-binary :all: --require-hashes \
      -r /opt/requirements.lock

# Node ищет пакеты вверх по дереву каталогов, поэтому /node_modules виден и из /work/examples.
# ln -T: если каталог с таким именем уже есть, сборка упадёт, а не положит ссылку внутрь него.
COPY puppeteer/package.json puppeteer/package-lock.json /opt/node/
RUN cd /opt/node && npm ci --ignore-scripts --no-audit --no-fund \
 && ln -sfnT /opt/node/node_modules /node_modules \
 && test "$(readlink -f /node_modules/puppeteer-core)" = /opt/node/node_modules/puppeteer-core

# Firefox из образа Playwright пропатчен под Juggler, для geckodriver нужен обычный релиз.
RUN set -eux; cd /tmp; \
    curl -fsSL -o gecko.tgz "https://github.com/mozilla/geckodriver/releases/download/v$GECKODRIVER_VERSION/geckodriver-v$GECKODRIVER_VERSION-linux64.tar.gz"; \
    curl -fsSL -o driver.zip "https://storage.googleapis.com/chrome-for-testing-public/$CHROMEDRIVER_VERSION/linux64/chromedriver-linux64.zip"; \
    curl -fsSL -o firefox.tar.xz "https://archive.mozilla.org/pub/firefox/releases/$FIREFOX_VERSION/linux-x86_64/en-US/firefox-$FIREFOX_VERSION.tar.xz"; \
    echo "$GECKODRIVER_SHA256  gecko.tgz" | sha256sum -c -; \
    echo "$CHROMEDRIVER_SHA256  driver.zip" | sha256sum -c -; \
    echo "$FIREFOX_SHA256  firefox.tar.xz" | sha256sum -c -; \
    tar -xzf gecko.tgz -C /usr/local/bin geckodriver; \
    python -m zipfile -e driver.zip /tmp/driver; \
    install -m 0755 /tmp/driver/chromedriver-linux64/chromedriver /usr/local/bin/chromedriver; \
    python -m tarfile -e firefox.tar.xz /opt; \
    rm -rf /tmp/*

ENV CHROMIUM_PATH=/ms-playwright/chromium-1260/chrome-linux64/chrome \
    PUPPETEER_EXECUTABLE_PATH=/ms-playwright/chromium-1260/chrome-linux64/chrome \
    FIREFOX_PATH=/opt/firefox/firefox \
    CHROMEDRIVER_PATH=/usr/local/bin/chromedriver \
    GECKODRIVER_PATH=/usr/local/bin/geckodriver
WORKDIR /work

# Отдельная цель: сам браузер — архив больше 1 ГБ.
FROM base AS camoufox
COPY camoufox/requirements.lock /opt/requirements-camoufox.lock
ENV XDG_CACHE_HOME=/opt/cache
# Сборка браузера и SHA-256 её архива для linux x86_64. Номер сборки задаёт сам пакет: camoucat
# 0.5.12 требует ровно camoucore 0.8.3, а в нём записан тег релиза. Архив лежит в релизе GitHub,
# и его могут заменить под тем же тегом. Пакет сверяет загрузку с суммой из GitHub API, а мы
# сверяем эту сумму со своей: при подмене сборка образа упадёт.
ARG CAMOUCAT_BUILD=159.0-beta.48
ARG CAMOUCAT_SHA256=712e6b1c7485e040ac12b37444730c59623b79276260b99bb7c77295ac6d170b
RUN uv pip install --python /opt/venv/bin/python --no-cache --only-binary :all: --require-hashes \
      -r /opt/requirements-camoufox.lock \
 && python -m camoucat fetch \
 && grep -qF "\"sha256\":\"$CAMOUCAT_SHA256\"" /opt/cache/camoucat/browsers/official/"$CAMOUCAT_BUILD"-*/version.json
# При запуске лаунчер и fontconfig пишут только в эти два каталога, а UID контейнера заранее
# неизвестен, поэтому их запись уходит в /tmp. Каталог уже существует — сборка упадёт (ln -T).
RUN for link in /opt/cache/fontconfig /opt/cache/camoucat/fontconfig; do \
      ln -sfnT /tmp "$link" && test "$(readlink -f "$link")" = /tmp || exit 1; \
    done
