// Tạo cặp khóa RSA cho extension để ID cố định giữa các máy và các lần cài.
// - keys/extension-key.pem: khóa riêng, GIỮ BÍ MẬT (dùng khi đóng gói .crx). Không commit.
// - keys/extension-id.json: public key (trường "key" của manifest) và extension ID.
import { generateKeyPairSync, createHash } from 'node:crypto';
import { existsSync, writeFileSync, readFileSync } from 'node:fs';
import { createPublicKey } from 'node:crypto';

const pemPath = new URL('../keys/extension-key.pem', import.meta.url);
const idPath = new URL('../keys/extension-id.json', import.meta.url);

let privatePem;
if (existsSync(pemPath)) {
  privatePem = readFileSync(pemPath, 'utf8');
  console.log('Đã có keys/extension-key.pem, dùng lại.');
} else {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  writeFileSync(pemPath, privatePem, { mode: 0o600 });
  console.log('Đã tạo keys/extension-key.pem');
}

const spkiDer = createPublicKey(privatePem).export({ type: 'spki', format: 'der' });
const publicKey = spkiDer.toString('base64');
// Extension ID = 32 ký tự đầu của SHA-256(public key DER), mỗi hex 0-f đổi thành a-p.
const id = createHash('sha256').update(spkiDer).digest('hex').slice(0, 32)
  .replace(/[0-9a-f]/g, (c) => String.fromCharCode(97 + parseInt(c, 16)));

writeFileSync(idPath, JSON.stringify({ id, publicKey }, null, 2) + '\n');
console.log('Extension ID:', id);
