const { ANTICAPTCHA_E2E, ANTICAPTCHA_URL, ANTICAPTCHA_KEY } = process.env;
if (ANTICAPTCHA_E2E !== '1' || !ANTICAPTCHA_URL || !ANTICAPTCHA_KEY) {
  console.log('skipped: нужны ANTICAPTCHA_E2E=1, ANTICAPTCHA_URL и ANTICAPTCHA_KEY живого сервиса');
} else {
  console.log('skipped: в M0 нет сценариев для живого сервиса');
}
