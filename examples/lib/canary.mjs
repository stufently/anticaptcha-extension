// Счётчик запросов: стоит в конфиге load-check вместо сервиса, двойник canary.py.
import { createServer } from 'node:http';

// Ключ-пустышка. Порт у счётчика каждый раз новый, поэтому запрос с этим ключом на этот адрес
// может прийти, только если фон прочитал вшитый конфиг.
export const PROBE_KEY = `ac_${'0'.repeat(32)}`;
const EXPECTED = 'POST /api/v1/task';
// На 401 расширение не повторяет запрос, поэтому он обязан остаться единственным.
const UNAUTHORIZED = 401;

export async function startCanary(defer) {
  const calls = { total: 0, expected: 0 };
  const server = createServer((req, res) => {
    req.resume();
    calls.total += 1;
    if (`${req.method} ${req.url}` === EXPECTED && req.headers.authorization === `Bearer ${PROBE_KEY}`) {
      calls.expected += 1;
    }
    res.writeHead(UNAUTHORIZED, { 'Content-Type': 'application/json' }).end('{}');
  });
  defer('Остановка счётчика запросов', () => { server.close(); server.closeAllConnections(); });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, calls };
}

export const calledOnce = ({ total, expected }) => total === 1 && expected === 1;
