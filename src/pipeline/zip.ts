import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";

/**
 * Archive zip d'un dossier (fichiers ordinaires seulement, noms en UTF-8), sans
 * outil externe : `zip` n'est pas installé partout.
 */
export function zipDirectory(root: string, folder: string, target: string): void {
  const files: string[] = [];
  const walk = (relative: string) => {
    for (const entry of readdirSync(join(root, relative)).sort()) {
      const path = `${relative}/${entry}`;
      if (statSync(join(root, path)).isDirectory()) walk(path);
      else files.push(path);
    }
  };
  walk(folder);

  const chunks: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const path of files) {
    const content = readFileSync(join(root, path));
    const data = deflateRawSync(content);
    const name = Buffer.from(path, "utf8");
    // Champs communs à l'en-tête local et à l'entrée du répertoire central.
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0); // version nécessaire
    common.writeUInt16LE(0x0800, 2); // noms en UTF-8
    common.writeUInt16LE(8, 4); // deflate
    common.writeUInt32LE(0x00210000, 6); // 1er janvier 1980
    common.writeUInt32LE(crc32(content), 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(content.length, 18);
    common.writeUInt16LE(name.length, 22);

    const local = Buffer.alloc(4);
    local.writeUInt32LE(0x04034b50);
    chunks.push(local, common, name, data);

    const central = Buffer.alloc(6);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    directory.push(central, common, tail, name);
    offset += local.length + common.length + name.length + data.length;
  }
  const size = directory.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(offset, 16);
  writeFileSync(target, Buffer.concat([...chunks, ...directory, end]));
}
