// Open exactly once: ownership, type, mode and key bytes refer to the same
// file descriptor, even if the pathname is renamed or replaced afterwards.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

export async function readDellPrivateKey(keyFile) {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function')
    throw Error('DELL_PRIVATE_KEY');
  const key = await open(keyFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await key.stat();
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) ||
        info.size < 1 || info.size > 65536) throw Error('DELL_PRIVATE_KEY');
    return await key.readFile('utf8');
  } finally {
    await key.close();
  }
}
