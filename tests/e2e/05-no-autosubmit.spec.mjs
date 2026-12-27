import { expectFilledNotSubmitted } from './assertions.mjs';
import { LIVE, SKIP_REASON, test } from './helpers.mjs';

test.skip(!LIVE, SKIP_REASON);

test('auto_submit=false: поле заполнено, форма не отправлена', async ({ open }) => {
  await expectFilledNotSubmitted(await open('turnstile.html', { auto_submit: false }));
});
