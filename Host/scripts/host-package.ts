import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { sourceBundle } from '../src/server/updates.ts';

const [source, platform, arch, file] = process.argv.slice(2);
if (!source || !platform || !arch || !file) throw new Error('用法：host-package.ts <Host> <系统> <架构> <文件>');
await pipeline(sourceBundle(source, platform, arch).stream, createWriteStream(file));
