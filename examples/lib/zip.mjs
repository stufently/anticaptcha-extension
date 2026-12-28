// Zip без сжатия из каталога: в Node нет своей записи архивов, а xpi — это обычный zip.
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { crc32 } from 'node:zlib';

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const END_SIGNATURE = 0x06054b50;
const VERSION = 20;
const UTF8_NAMES = 0x0800;
const DOS_EPOCH = 0x0021; // 1980-01-01: ноль — недопустимая дата

const u16 = value => { const out = Buffer.alloc(2); out.writeUInt16LE(value); return out; };
const u32 = value => { const out = Buffer.alloc(4); out.writeUInt32LE(value); return out; };

export async function zipDirectory(directory, target) {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const files = entries.filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort();
  const local = [];
  const central = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(relative(directory, file).split(sep).join('/'));
    const data = await readFile(file);
    // Общая часть обоих заголовков: метод 0 (без сжатия), время, дата, CRC, размеры, длины.
    const common = Buffer.concat([u16(VERSION), u16(UTF8_NAMES), u16(0), u16(0), u16(DOS_EPOCH),
      u32(crc32(data)), u32(data.length), u32(data.length), u16(name.length), u16(0)]);
    const record = Buffer.concat([u32(LOCAL_SIGNATURE), common, name, data]);
    local.push(record);
    // Комментарий, номер диска, внутренние атрибуты (по 2 байта), внешние атрибуты, смещение.
    central.push(Buffer.concat([u32(CENTRAL_SIGNATURE), u16(VERSION), common,
      u16(0), u16(0), u16(0), u32(0), u32(offset), name]));
    offset += record.length;
  }
  const directoryBytes = Buffer.concat(central);
  const end = Buffer.concat([u32(END_SIGNATURE), u16(0), u16(0), u16(files.length), u16(files.length),
    u32(directoryBytes.length), u32(offset), u16(0)]);
  await writeFile(target, Buffer.concat([...local, directoryBytes, end]), { mode: 0o600, flag: 'wx' });
}
