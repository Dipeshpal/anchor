// Round trip against the real R2 bucket using the branch's own driver code.
//
// Build the driver to plain CommonJS first, then run:
//   cd server && npx tsc src/storage/r2-storage.driver.ts src/storage/sigv4.ts \
//     src/storage/storage.types.ts --outDir /tmp/r2build --module commonjs \
//     --target es2022 --moduleResolution node --skipLibCheck --esModuleInterop
//   node /tmp/anchor/server/scripts/r2-roundtrip.cjs <accessKeyFile> <secretFile>
//
// The two files are the vault-written credential files; this script never
// prints them.
const { readFileSync } = require('node:fs');
const { R2StorageDriver } = require('/tmp/r2build/r2-storage.driver.js');

const [accessKeyFile, secretFile] = process.argv.slice(2);
if (!accessKeyFile || !secretFile) {
  console.error('usage: node r2-roundtrip.cjs <accessKeyFile> <secretFile>');
  process.exit(2);
}

const read = (path) => readFileSync(path, 'utf8').trim();

const driver = new R2StorageDriver({
  accessKeyId: read(accessKeyFile),
  secretAccessKey: read(secretFile),
  host: '19a9e627d0c078cca7cba30978a221c5.eu.r2.cloudflarestorage.com',
  bucket: 'anchor-attachments',
  region: 'auto',
  service: 's3',
  presignExpiresIn: 300,
});

const key = `attachments/roundtrip/${Date.now()}-probe.txt`;
const body = Buffer.from(`anchor r2 round trip ${new Date().toISOString()}`);

const log = (step, detail = '') => console.log(`${step}: ${detail}`);

async function main() {
  await driver.put(key, body, { contentType: 'text/plain' });
  log('put', 'ok');

  log('exists', await driver.exists(key));

  const object = await driver.get(key);
  if (!object) throw new Error('get returned null after a successful put');
  const chunks = [];
  for await (const chunk of object.body) chunks.push(Buffer.from(chunk));
  const readBack = Buffer.concat(chunks).toString('utf8');
  log('get', readBack === body.toString('utf8') ? 'contents match' : `MISMATCH: ${readBack}`);

  const upload = await driver.presignUpload('attachments/roundtrip/presigned.txt', {
    contentType: 'text/plain',
  });
  const putResponse = await fetch(upload.url, {
    method: 'PUT',
    headers: { 'content-type': 'text/plain' },
    body: new Uint8Array(Buffer.from('presigned put')),
  });
  log('presigned put', putResponse.status);

  const download = await driver.presignDownload('attachments/roundtrip/presigned.txt');
  const getResponse = await fetch(download);
  log('presigned get', `${getResponse.status} ${await getResponse.text()}`);

  await driver.delete(key);
  await driver.delete('attachments/roundtrip/presigned.txt');
  log('delete', 'ok');
  log('exists after delete', await driver.exists(key));
  await driver.deletePrefix('attachments/roundtrip');
  log('deletePrefix', 'ok');
}

main().catch((error) => {
  console.error('FAILED:', error instanceof Error ? error.message : error);
  process.exit(1);
});
