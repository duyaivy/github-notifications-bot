import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const parameters = { N: 65536, r: 8, p: 2, maxmem: 80 * 1024 * 1024 };
const passwordHashFormat = /^scrypt:([a-f0-9]{32}):([a-f0-9]{64})$/;

export function isOwnerPasswordHash(value: string | undefined): value is string {
  return typeof value === "string" && passwordHashFormat.test(value);
}

export async function verifyOwnerPassword(password: string, encoded: string): Promise<boolean> {
  const match = passwordHashFormat.exec(encoded);
  if (!match?.[1] || !match[2] || !password || Buffer.byteLength(password) > 1024) return false;
  const digest = await derive(password, Buffer.from(match[1], "hex"));
  return timingSafeEqual(digest, Buffer.from(match[2], "hex"));
}

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolveKey, reject) => {
    scrypt(password, salt, 32, parameters, (error, key) => {
      if (error) reject(error);
      else resolveKey(key);
    });
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.from(chunk);
    length += buffer.length;
    if (length > 1024) break;
    chunks.push(buffer);
  }
  if (length < 16 || length > 1024) {
    process.stderr.write("Provide a strong owner password of 16 to 1024 bytes on stdin.\n");
    process.exitCode = 1;
  } else {
    const salt = randomBytes(16);
    const digest = await derive(Buffer.concat(chunks).toString("utf8"), salt);
    process.stdout.write(`DASHBOARD_OWNER_PASSWORD_HASH=scrypt:${salt.toString("hex")}:${digest.toString("hex")}\n`);
  }
}
