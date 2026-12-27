import { expectFilledNotSubmitted } from './assertions.mjs';
import { LIVE, SKIP_REASON, test } from './helpers.mjs';

test.skip(!LIVE, SKIP_REASON);

test('платёжная форма: заполнена, но не отправлена при auto_submit=true', async ({ open }) => {
  await expectFilledNotSubmitted(await open('payment-form.html', { auto_submit: true }));
});
