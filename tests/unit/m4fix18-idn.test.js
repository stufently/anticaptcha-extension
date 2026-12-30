import assert from 'node:assert/strict';
import test from 'node:test';
import nodeUrl from 'node:url';
import { leaks, scrub, secretsFrom } from '../e2e/secrets.mjs';

const KEY = 'ac_' + '1'.repeat(32);
const ASCII_IDN = 'https://xn--e1afmkfd.xn--p1ai:8443/';
const UPPER_IDN = 'https://XN--E1AFMKFD.XN--P1AI:8443/';
const IDN = 'https://\uFEFFпример.рф:8443/';
const DOT = 'https://a\tb.example\t.:8443/';
const LETTER = 'https://a\uFEFFb.example:8443/';
const WORD = 'https://task\uFEFF.example.net/';

function check(url, line, expected) {
  const secrets = secretsFrom({ ANTICAPTCHA_URL: url, ANTICAPTCHA_KEY: KEY });
  assert.equal(leaks(line, secrets), expected !== line, line);
  assert.equal(scrub(line, secrets), expected, line);
  const { hostname } = new URL(url);
  const short = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
  assert.ok(!secrets.some(form => form !== hostname && form !== short && hostname.startsWith(form)), line);
}

test('секреты: после BOM резолвер видит кириллицу и короткий IPv4', () => {
  check(IDN, 'connect пример.рф failed', 'connect *** failed');
  check(IDN, 'connect пример.рф:8443 failed', 'connect *** failed');
  check(IDN, 'getaddrinfo ENOTFOUND пример.рф', 'getaddrinfo ENOTFOUND ***');
  check('https://\uFEFFпример.рф/', 'connect пример.рф failed', 'connect *** failed');
  check('https://\uFEFF10.1:8443/', 'connect 10.1:8443 failed', 'connect *** failed');
});

test('секреты: после конечной точки резолвер снимает и таб перед ней', () => {
  check(DOT, 'connect a\tb.example failed', 'connect *** failed');
  check(DOT, 'connect a\tb.example:8443 failed', 'connect *** failed');
});

test('секреты: BOM внутри имени не обрывает его на первом слове', () => {
  check(LETTER, 'connect a\uFEFFb.example:8443 failed', 'connect *** failed');
  check(WORD, 'connect task\uFEFF.example.net failed', 'connect *** failed');
});

test('секреты: служебные адреса, начало имени и чужой хост остаются в выводе', () => {
  for (const [url, line] of [
    ['http://\uFEFF127.0.0.1:80/', 'connect 127.0.0.1:80 failed'],
    ['http://127.\t0.0.1/', 'listen on 127.0.0.1 ok'],
    [LETTER, 'There is a problem with a form'],
    [WORD, 'task 1 accepted'],
    [IDN, 'connect example.org failed'],
    [LETTER, 'form a submitted'],
    [WORD, 'the task is ready'],
    [ASCII_IDN, 'connect example.org failed'],
    [ASCII_IDN, 'listen on localhost ok'],
    [ASCII_IDN, 'POST /api/v1/2/instructure/get/ OK'],
  ]) {
    check(url, line, line);
  }
});

test('секреты: в порте остаётся внутренний таб после снятия хвостового', () => {
  check('http://127.0.0.1:41\t23\t/', 'connect 127.0.0.1:41\t23 failed', 'connect *** failed');
});

test('секреты: после BOM сохраняются нули порта при снятии таба из имени', () => {
  check('https://\uFEFF127.\t0.0.1:08443/', 'connect 127.0.0.1:08443 failed', 'connect *** failed');
});

test('секреты: пробел за URL не входит в имя с табом', () => {
  check('https://a\tb.example ', 'getaddrinfo ENOTFOUND a\tb.example', 'getaddrinfo ENOTFOUND ***');
});

test('секреты: браузер и резолвер печатают punycode кириллицей', () => {
  for (const [url, name] of [
    [ASCII_IDN, 'пример.рф'],
    [ASCII_IDN, 'пример.рф:8443'],
    ['https://xn--e1afmkfd.xn--p1ai/', 'пример.рф'],
    [ASCII_IDN, encodeURIComponent('пример.рф')],
    ['https://xn--j1adp.xn--e1afmkfd.xn--p1ai:8443/', 'мск.пример.рф'],
    ['https://xn--e1afmkfd.xn--p1ai.:8443/', 'пример.рф'],
    [UPPER_IDN, 'пример.рф'],
    ['https://\uFEFFxn--e1afmkfd.xn--p1ai:8443/', 'пример.рф'],
  ]) {
    check(url, 'connect ' + name + ' failed', 'connect *** failed');
  }
  check(ASCII_IDN, 'getaddrinfo ENOTFOUND пример.рф', 'getaddrinfo ENOTFOUND ***');
});

test('секреты: без метки xn-- имя не декодируется', t => {
  const decode = t.mock.method(nodeUrl, 'domainToUnicode');
  const encode = t.mock.method(globalThis, 'encodeURIComponent');
  check('https://API.example/', 'connect api.example failed', 'connect *** failed');
  assert.equal(encode.mock.calls.filter(call => call.arguments[0] === 'api.example').length, 1);
  check('https://api-xn--test.example/', 'connect api-xn--test.example failed', 'connect *** failed');
  check(WORD, 'task 1 accepted', 'task 1 accepted');
  assert.equal(decode.mock.callCount(), 0);
});

test('секреты: совпавшее с каноническим имя не кодируется повторно', t => {
  // Map скроет дубли, а верхний регистр отличает написанное имя от канонического.
  const { hostname } = new URL(UPPER_IDN);
  t.mock.method(nodeUrl, 'domainToUnicode', () => hostname);
  const encode = t.mock.method(globalThis, 'encodeURIComponent');
  check(UPPER_IDN, 'connect example.org failed', 'connect example.org failed');
  assert.equal(encode.mock.calls.filter(call => call.arguments[0] === hostname).length, 1);
});

test('секреты: голый loopback и код точки остаются в обычном тексте', () => {
  for (const [url, line] of [
    ['https://localhost./', 'listen on localhost ok'],
    ['https://localhost.:8443/', 'task 1 accepted'],
    ['https://1/', 'task 1 ready'],
    ['https://1/', 'listen on 1 ok'],
    ['https://%2E/', 'path %2E ok'],
    ['https://%2E/', 'task 1 accepted'],
    ['https://localhost./', 'connect example.org failed'],
    ['https://LOCALHOST.:8443/', 'listen on localhost ok'],
    ['https://%2E.:8443/', 'path %2E ok'],
    ['https://0.1/', 'task 1 ready'],
    ['http://127.1:8080/', 'listen on 127.1 ok'],
    ['https://0.1/', 'listen on 0.1 ok'],
    ['http://0.1:80/', 'listen on 0.1 ok'],
    ['http://\uFEFF0.1:80/', 'listen on 0.1 ok'],
  ]) {
    check(url, line, line);
  }
});

test('секреты: полный IPv4 скрыт и при короткой записи в конфиге', () => {
  for (const [url, line] of [
    ['https://0.0.0.1/', 'connect 0.0.0.1 failed'],
    ['https://0.1:80/', 'connect 0.0.0.1 failed'],
    ['https://0.12.34.56/', 'connect 0.12.34.56 failed'],
    ['https://1/', 'connect 0.0.0.1 failed'],
  ]) {
    check(url, line, 'connect *** failed');
  }
  check('https://0.0.0.1/', 'path 0.0.0.1 ok', 'path *** ok');
});

test('секреты: при BOM короткий IPv4 с портом остаётся видимым, если он строгий префикс полного адреса', () => {
  for (const [short, full] of [
    ['172.16.0', '172.16.0.0'],
    ['10.0', '10.0.0.0'],
    ['127.0.0', '127.0.0.0'],
  ]) {
    const url = 'https://' + short + '\uFEFF:8443/';
    const line = 'connect ' + short + ':8443 failed';
    check(url, 'connect ' + full + ':8443 failed', 'connect *** failed');
    check(url, line, line);
    check('https://' + short + ':8443/', line, 'connect *** failed');
  }
  check('https://172.16.0\uFEFF:8443/', 'subnet 172.16.0 set', 'subnet 172.16.0 set');
  check('https://10.1.2\uFEFF:8443/', 'connect 10.1.2:8443 failed', 'connect *** failed');
});

test('секреты: порт и полный URL скрыты даже у служебных адресов и точки', () => {
  for (const [url, address] of [
    ['https://localhost.:8443/', 'localhost.:8443'],
    ['https://localhost.:8443/', 'localhost:8443'],
    ['http://0.1:80/', '0.1:80'],
    ['http://0.1:80/', '0.1%3A80'],
    ['https://1/', 'https://1/'],
    ['https://1/', 'https%3A%2F%2F1%2F'],
    ['http://127.1:8080/', '127.0.0.1:8080'],
    ['https://0.0.0.1:8443/', '0.0.0.1:8443'],
    ['https://%2E/', 'https://%2E/'],
    ['https://%2E.:8443/', '%2E.:8443'],
    ['https://%2E.:8443/', '%2E:8443'],
    ['https://%2E.:8443/', '..:8443'],
    ['http://\uFEFFlocalhost.:80/', 'localhost.:80'],
    ['http://\uFEFF0.1:80/', '0.1:80'],
    ['http://\uFEFF0.0.0.1:80/', '0.0.0.1:80'],
  ]) {
    check(url, 'connect ' + address + ' failed', 'connect *** failed');
  }
  check('http://127.0.0.1./x', 'GET http://127.0.0.1./x 200', 'GET *** 200');
});

test('секреты: похожие на loopback и частично закодированные имена скрыты', () => {
  for (const [url, name] of [
    ['https://svc.example.:8443/', 'svc.example'],
    ['https://localhost../', 'localhost.'],
    ['https://0.example/', '0.example'],
    ['https://0.intranet.corp:8443/', '0.intranet.corp'],
    ['https://127.example/', '127.example'],
    ['https://svc%2Eexample/', 'svc%2Eexample'],
    ['https://%31.example/', '%31.example'],
  ]) {
    check(url, 'connect ' + name + ' failed', 'connect *** failed');
  }
  check('https://0.example/', 'host 0.example ok', 'host *** ok');
});

test('секреты: смешанные метки скрыты в исходном виде, Unicode и punycode', () => {
  const url = 'https://мск.xn--e1afmkfd.xn--p1ai/';
  for (const name of ['мск.xn--e1afmkfd.xn--p1ai', 'мск.пример.рф', 'xn--j1adp.xn--e1afmkfd.xn--p1ai']) {
    check(url, 'connect ' + name + ' failed', 'connect *** failed');
  }
});

test('секреты: полный список форм обычных адресов сохраняется вместе с порядком', () => {
  for (const [url, expected] of [
    ['http://127.0.0.1:4123/', [
      'http%3A%2F%2F127.0.0.1%3A4123%2F',
      'http%3A%2F%2F127.0.0.1%3A4123',
      'http://127.0.0.1:4123/',
      'http://127.0.0.1:4123',
      '127.0.0.1%3A4123',
      '127.0.0.1:4123',
    ]],
    ['https://svc.example.net:8443/api', [
      'https%3A%2F%2Fsvc.example.net%3A8443%2Fapi',
      'https://svc.example.net:8443/api',
      'svc.example.net%3A8443',
      'svc.example.net:8443',
      'svc.example.net',
    ]],
    ['http://[fd00::1]:9/', [
      'http%3A%2F%2F%5Bfd00%3A%3A1%5D%3A9%2F',
      'http%3A%2F%2F%5Bfd00%3A%3A1%5D%3A9',
      '%5Bfd00%3A%3A1%5D%3A9',
      'http://[fd00::1]:9/',
      'http://[fd00::1]:9',
      '%5Bfd00%3A%3A1%5D',
      'fd00%3A%3A1%3A9',
      '[fd00::1]:9',
      'fd00%3A%3A1',
      'fd00::1:9',
      '[fd00::1]',
      'fd00::1',
    ]],
    ['https://10.1.2.3/', [
      'https%3A%2F%2F10.1.2.3%2F',
      'https%3A%2F%2F10.1.2.3',
      'https://10.1.2.3/',
      'https://10.1.2.3',
      '10.1.2.3',
    ]],
    ['https://private.corp:8443/', [
      'https%3A%2F%2Fprivate.corp%3A8443%2F',
      'https%3A%2F%2Fprivate.corp%3A8443',
      'https://private.corp:8443/',
      'https://private.corp:8443',
      'private.corp%3A8443',
      'private.corp:8443',
      'private.corp',
    ]],
  ]) {
    assert.deepEqual(secretsFrom({ ANTICAPTCHA_URL: url }), expected, url);
  }
});

test('секреты: развёрнутый IPv6 остаётся секретом в написании из конфига', () => {
  const url = 'https://[2001:0:0:0:0:0:0:1]:8443/';
  check(url, 'getaddrinfo ENOTFOUND 2001:0:0:0:0:0:0:1', 'getaddrinfo ENOTFOUND ***');
  check(url, 'connect [2001:0:0:0:0:0:0:1] failed', 'connect *** failed');
  check(url, 'connect 2001:0:0:0:0:0:0:1:8443 failed', 'connect *** failed');
  check(url, 'connect [2001::1]:8443 failed', 'connect *** failed');
  check(url, 'connect 2001::1 failed', 'connect *** failed');
  // Сжатое написание в конфиге не разворачивается обратно: его в выводе взяться не откуда.
  check('https://[2001:db8::1]:8443/', 'connect 2001:0db8::1 failed', 'connect 2001:0db8::1 failed');
});

test('секреты: IPv6 без скобок и с написанным портом маскируется, голый loopback — нет', () => {
  const url = 'https://[::1]:41\t23/';
  check(url, 'connect ::1:41\t23 failed', 'connect *** failed');
  check(url, 'connect [::1]:41\t23 failed', 'connect *** failed');
  check(url, 'connect [::1]:4123 failed', 'connect *** failed');
  check('https://[fd00::1]:41\t23/', 'connect fd00::1:41\t23 failed', 'connect *** failed');
  // Исключение голого loopback сохраняется, даже когда написание не каноническое.
  check(url, 'listen on ::1 ok', 'listen on ::1 ok');
  check('http://[::1]:9000', 'слушаем ::1 и localhost', 'слушаем ::1 и localhost');
  check('http://[0:0:0:0:0:0:0:1]:9000', 'слушаем ::1 и localhost', 'слушаем ::1 и localhost');
  check('http://[0:0:0:0:0:0:0:1]:9000', 'getaddrinfo ENOTFOUND [0:0:0:0:0:0:0:1]', 'getaddrinfo ENOTFOUND ***');
});

test('секреты: BOM перед конечной точкой не ломает написание имени', () => {
  const url = 'https://a\tb.example\uFEFF.:8443/';
  check(url, 'connect a\tb.example failed', 'connect *** failed');
  check(url, 'connect a\tb.example:8443 failed', 'connect *** failed');
  check(url, 'task a\\tb.example accepted', 'task a\\tb.example accepted');
});

test('секреты: CR и LF внутри имени остаются секретами', () => {
  check('https://x\ry.example.net:8443/', 'connect x\ry.example.net failed', 'connect *** failed');
  check('https://pri\rv.example/', 'connect pri\rv.example failed', 'connect *** failed');
  check('https://x\ny.example.net:8443/', 'connect x\ny.example.net failed', 'connect *** failed');
  check('https://x\ny.example.net:8443/', 'getaddrinfo ENOTFOUND x\ny.example.net', 'getaddrinfo ENOTFOUND ***');
  // Две литеры «\» и «r» — не управляющий символ: такого написания в секретах нет.
  check('https://x\ry.example.net:8443/', 'connect x\\ry.example.net failed', 'connect x\\ry.example.net failed');
  check('https://x\ny.example.net:8443/', 'connect x\\ny.example.net failed', 'connect x\\ny.example.net failed');
  check('https://pri\rv.example/', 'connect prsrv.example failed', 'connect prsrv.example failed');
});
