// Локальная заглушка API AMO v5: ровно те маршруты, которыми пользуются web-ext sign и tools/amo.mjs.
import { createHash, createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { JSZip } from '../../tools/check-package.mjs';

export const ISSUER = 'user:12345:67';
export const SECRET = 'stub-secret-0123456789abcdef';
export const GUID = 'stub@example.com';
export const VERSION = '1.2.3';
const VERSION_ID = 7;
const PREFIX = '/api/v5/addons/';
const MAX_TOKEN_LIFETIME_S = 300;
const MAX_DETAIL = 500; // как в tools/amo.mjs

const listen = async handler => {
  const server = createServer(handler);
  await new Promise(resolve => { server.listen(0, '127.0.0.1', resolve); });
  return { origin: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }) };
};

const isValid = header => {
  const [, body, signature] = /^JWT ([\w-]+\.[\w-]+)\.([\w-]+)$/.exec(header ?? '') ?? [];
  if (!body) return false;
  const { iss, iat, exp } = JSON.parse(Buffer.from(body.split('.')[1], 'base64url'));
  return iss === ISSUER && exp > Date.now() / 1000 && exp - iat <= MAX_TOKEN_LIFETIME_S
    && createHmac('sha256', SECRET).update(body).digest('base64url') === signature;
};

/** Подпись AMO: те же файлы плюс META-INF. change правит архив перед отдачей. */
export async function signedXpi(xpi, change = () => {}) {
  const zip = await JSZip.loadAsync(xpi);
  zip.file('META-INF/mozilla.rsa', 'signature');
  zip.file('META-INF/manifest.mf', 'digests');
  change(zip);
  return zip.generateAsync({ type: 'nodebuffer' });
}

/**
 * state.version — версия в AMO или null. state.faults — очередь ответов вместо настоящих: { 'GET version': [503] }.
 * state.hash — file.hash вместо настоящей суммы.
 * state.tokens — все увиденные Authorization, state.calls — запросы, state.foreign — заголовки на чужом origin.
 */
export async function startAmo(state) {
  Object.assign(state, { version: null, faults: {}, calls: [], tokens: [], foreign: [], approve: true, ...state });
  // Архив собирается один раз: в нём время создания, и сумма второй сборки могла бы отличаться.
  const signed = async () => (state.signed ??= await signedXpi(state.xpi, state.change));
  const cdn = await listen(async (request, response) => {
    state.foreign.push(request.headers.authorization);
    response.end(await signed());
  });
  const amo = await listen(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const json = (status, value) => {
      response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    };
    const { authorization } = request.headers;
    const path = decodeURIComponent(request.url);
    const [, guid, id] = /\/addon\/([^/]+)\/versions\/([^/]+)\/$/.exec(path) ?? [];
    const route = path.startsWith('/file') ? 'file' : /\/versions\//.test(path) ? 'version' : path.slice(PREFIX.length).split('/')[0];
    const call = `${request.method} ${route}`;
    state.calls.push(call);
    state.tokens.push(authorization);
    if (!isValid(authorization)) return json(401, { detail: 'bad token' });
    const fault = state.faults[call]?.shift();
    // Худший случай: сервер возвращает в ошибке сам токен и секрет, и обрезка ответа приходится на середину секрета.
    if (fault === 'silence') return undefined;
    if (fault) return json(fault, { detail: `${authorization} ${ISSUER} ${SECRET}`.padStart(MAX_DETAIL) });
    if (route === 'version' && (guid !== GUID || ![`v${VERSION}`, String(VERSION_ID)].includes(id))) {
      return json(404, { detail: 'wrong address' });
    }
    const form = () => new Response(Buffer.concat(chunks), { headers: { 'Content-Type': request.headers['content-type'] } }).formData();
    const upload = { uuid: 'upload-1', processed: true, valid: true };
    switch (call) {
      case 'POST upload': {
        const data = await form();
        state.channel = data.get('channel');
        state.xpi = Buffer.from(await data.get('upload').arrayBuffer());
        return json(201, upload);
      }
      case 'GET upload': return json(200, upload);
      case 'PUT addon':
        state.version = { id: VERSION_ID, channel: state.channel, source: null, file: { status: 'unreviewed' } };
        return json(200, { guid: 'g', version: { id: VERSION_ID, edit_url: `${amo.origin}/edit` } });
      case 'GET version':
        if (!state.version) return json(404, { detail: 'Not found.' });
        if (state.version.file.status === 'unreviewed' && state.approve) state.version.file.status = 'public';
        return json(200, { ...state.version, file: {
          ...state.version.file, url: `${(state.useCdn ? cdn : amo).origin}/file/a.xpi`,
          hash: state.hash ?? `sha256:${createHash('sha256').update(await signed()).digest('hex')}`,
        } });
      case 'PATCH version': {
        const source = (await form()).get('source');
        state.sourceName = source.name;
        state.source = Buffer.from(await source.arrayBuffer());
        state.version.source = 'https://example.com/source.zip';
        return json(200, state.version);
      }
      case 'GET file':
        if (state.redirect) return response.writeHead(302, { Location: `${cdn.origin}/a.xpi` }).end();
        return response.end(await signed());
      default: return json(405, { detail: call });
    }
  });
  return { baseUrl: `${amo.origin}/api/v5/`, close: () => Promise.all([amo.close(), cdn.close()]) };
}
