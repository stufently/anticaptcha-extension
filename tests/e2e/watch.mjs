// Перехватчики стенда: запросы расширения к сервису и отправки формы фикстуры.

// Токены тестовых ключей одинаковы у всех задач, а виджет может выдать такой же сам.
// Метка с номером задачи в ответе сервиса делает токен уникальным: значение с меткой
// могло прийти в поле только из ответа на эту задачу.
export const markToken = (taskId, token) => `e${taskId}.${token}`;

export async function watchService(context, { serviceUrl, taskPath }) {
  const service = { calls: [], taskIds: [] };
  const { origin } = new URL(serviceUrl);
  await context.route(url => url.origin === origin, async route => {
    const request = route.request();
    const call = { method: request.method(), path: new URL(request.url()).pathname, status: null };
    service.calls.push(call);
    try {
      const response = await route.fetch();
      call.status = response.status();
      const body = await response.json().catch(() => null);
      if (call.method === 'POST' && call.path.endsWith(taskPath) && body?.task_id) {
        service.taskIds.push(body.task_id);
      }
      if (typeof body?.result?.token === 'string') {
        body.result.token = markToken(body.task_id, body.result.token);
        await route.fulfill({ status: call.status, json: body });
      } else {
        await route.fulfill({ response });
      }
    } catch {
      await route.abort().catch(() => {});
    }
  });
  return service;
}

// Сабмит уходит настоящему серверу фикстур, а браузер получает 204 и остаётся на
// странице: навигация стёрла бы маркеры, а удержанный ответ блокирует чтение DOM.
export async function watchSubmits(page, { host, port }) {
  const submits = [];
  await page.route(url => url.hostname === host && url.pathname === '/submitted', async route => {
    const request = route.request();
    const submit = {
      topFrame: request.frame() === page.mainFrame(),
      fields: new URLSearchParams(request.postData() ?? ''),
      accepted: false,
    };
    submits.push(submit);
    try {
      // Адрес подменяем явно: route.fetch идёт из Node, мимо host-resolver-rules.
      const response = await route.fetch({ url: `http://127.0.0.1:${port}/submitted` });
      submit.accepted = (await response.text()).includes('data-submitted="1"');
      await route.fulfill({ status: 204 });
    } catch {
      await route.abort().catch(() => {});
    }
  });
  return submits;
}
