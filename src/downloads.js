import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, lstat, mkdir, readdir, rm, rmdir, unlink } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { webUrl } from './web-policy.js';

const incomplete = /\.(?:crdownload|part|tmp)$/i;
const diagnostic = /(?:\.log(?:\.\d+)?$|^(?:screenshot|screen[ -]?capture|playwright-report|console|trace)(?:[._ -]|$))/i;

export async function stageDownloads({ staging, destination, downloads, now = Date.now, settleMs = 60_000 }) {
  if (resolve(staging) === resolve(destination)) throw new Error('Download directories must differ');
  if (!Number.isSafeInteger(settleMs) || settleMs < 1) throw new Error('Invalid download settling time');
  const staged = [];
  for (const { filename, url, kind } of downloads) {
    if (kind !== 'download' || typeof filename !== 'string' || filename !== basename(filename) ||
        /^[.]|[<>:"/\\|?*\x00-\x1f\x7f]|[. ]$/.test(filename) ||
        incomplete.test(filename) || diagnostic.test(filename)) continue;
    const host = webUrl(url).hostname.replace(/[^a-z0-9.-]/gi, '-');
    const source = join(staging, filename);
    const key = createHash('sha256').update(filename).digest('hex');
    const claim = join(staging, '.' + key + '.staging');
    try {
      await mkdir(claim, { mode: 0o700 });
    } catch (error) {
      if (error.code === 'EEXIST') continue;
      throw error;
    }
    try {
      const info = await lstat(source).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (!info?.isFile() || now() - info.mtimeMs < settleMs) continue;
      const names = await readdir(staging);
      if (names.some(name => incomplete.test(name) && name.replace(incomplete, '').toLowerCase() === filename.toLowerCase())) continue;
      const month = new Date(info.mtimeMs).toISOString().slice(0, 7);
      const folder = join(destination, month);
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const temporary = join(folder, '.' + randomUUID() + '.tmp');
      try {
        await copyFile(source, temporary, constants.COPYFILE_EXCL);
        const after = await lstat(source);
        if (after.ino !== info.ino || after.size !== info.size || after.mtimeMs !== info.mtimeMs ||
            after.ctimeMs !== info.ctimeMs) continue;
        const extension = extname(filename);
        const name = host + '-' + basename(filename, extension);
        for (let index = 1; ; index++) {
          const tagged = name + (index === 1 ? '' : '-' + index) + extension;
          try {
            await link(temporary, join(folder, tagged));
          } catch (error) {
            if (error.code === 'EEXIST') continue;
            throw error;
          }
          await unlink(source);
          staged.push(month + '/' + tagged);
          break;
        }
      } finally {
        await rm(temporary, { force: true });
      }
    } finally {
      await rmdir(claim);
    }
  }
  return staged;
}
