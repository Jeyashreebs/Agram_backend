import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCallback);
const passwordKeyLength = 64;
const sessionCookieName = "hsd_admin_session";
const passwordParameters = { N: 16384, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };
const dummySalt = Buffer.from("1a72a3c4d5e6f708192a3b4c5d6e7f80", "hex");

export async function hashAdminPassword(password) {
  const salt = randomBytes(16);
  const derivedKey = await scrypt(password, salt, passwordKeyLength, passwordParameters);
  return `scrypt$${passwordParameters.N}$${passwordParameters.r}$${passwordParameters.p}$${salt.toString("hex")}$${derivedKey.toString("hex")}`;
}

export async function verifyAdminPassword(password, encodedHash) {
  if (typeof encodedHash !== "string") {
    await scrypt(password, dummySalt, passwordKeyLength, passwordParameters);
    return false;
  }

  const [algorithm, costText, blockSizeText, parallelizationText, saltText, keyText] =
    encodedHash.split("$");
  const cost = Number(costText);
  const blockSize = Number(blockSizeText);
  const parallelization = Number(parallelizationText);

  if (
    algorithm !== "scrypt" ||
    !Number.isInteger(cost) ||
    cost < 2 ||
    cost > 32768 ||
    !Number.isInteger(blockSize) ||
    blockSize < 1 ||
    blockSize > 16 ||
    !Number.isInteger(parallelization) ||
    parallelization < 1 ||
    parallelization > 4 ||
    !/^[a-f0-9]{32}$/i.test(saltText ?? "") ||
    !/^[a-f0-9]{128}$/i.test(keyText ?? "")
  ) {
    await scrypt(password, dummySalt, passwordKeyLength, passwordParameters);
    return false;
  }

  const expectedKey = Buffer.from(keyText, "hex");
  const actualKey = await scrypt(password, Buffer.from(saltText, "hex"), expectedKey.length, {
    N: cost,
    r: blockSize,
    p: parallelization,
    maxmem: 128 * 1024 * 1024,
  });
  return timingSafeEqual(actualKey, expectedKey);
}

export function createSessionToken() {
  return randomBytes(32).toString("hex");
}

export function hashSessionToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

export { sessionCookieName };
