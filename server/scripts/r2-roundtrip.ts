// Round trip against the real R2 bucket using the branch's own driver code.
// Credentials come from files the vault wrote (never printed). Run:
//   node --experimental-strip-types /tmp/anchor/server/scripts/r2-roundtrip.ts
import { readFileSync } from 'node:fs';
import { R2StorageDriver } from '../src/storage/r2-storage.driver.ts';

const read = (name: string) =>
  readFileSync(`/home/sandbox/.vault/${name}/password`, 'utf8').trim();

const driver = new R2StorageDriver({
  accessKeyId: read('cloudflare-r2-anchor-attachments-s3'),
  secretAccessKey: read('cloudflare-r2-anchor-attachments-s3-secret'),
  host: '19a9e627d0c078cca7cba30978a221c5.eu.r2.cloudflarestorage.com',
  bucket: 'anchor-attachments',
  region: 'auto',
  service: 's3',
  presignExpiresIn: 300,
});

const key = `attachments/roundtrip/${Date.now()}-probe.txt`;
const body = Buffer.from(`anchor r2 round trip ${new Date().toISOString()}`);

const log = (step: string, detail: unknown = '') =>
  console.log(`${step}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);

async function main() {
  await driver.put(key, body, { contentType: 'text/plain' });
  log('put', 'ok');

  log('exists', await driver.exists(key));

  const object = await driver.get(key);
  if (!object) throw new Error('get returned null after a successful put');
  const chunks: Buffer[] = [];
  for await (const chunk of object.body) chunks.push(Buffer.from(chunk as Buffer));
  const readBack = Buffer.concat(chunks).toString('utf8');
  log('get', readBack === body.toString('utf8') ? 'contents match' : `MISMATCH: ${readBack}`);

  const upload = await driver.presignUpload(`attachments/roundtrip/presigned.txt`, {
    contentType: 'text/plain',
  });
  const putResponse = await fetch(upload.url, {
    method: 'PUT',
    headers: { 'content-type': 'text/plain' },
    body: new Uint8Array(Buffer.from('presigned put')),
  });
  log('presigned put', `${putResponse.status}`);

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
