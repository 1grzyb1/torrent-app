import fs from 'fs/promises';
import path from 'path';
import bcrypt from 'bcrypt';

const DATA_DIR = path.join(process.cwd(), 'data');
const CRED_FILE = path.join(DATA_DIR, 'credentials.json');

async function ensureDataDir() {
  await fs.mkdir(DATA_DIR, { recursive: true });
}

export async function hasCredentials() {
  try {
    await fs.access(CRED_FILE);
    return true;
  } catch {
    return false;
  }
}

export async function setupCredentials(username, password) {
  await ensureDataDir();
  const passwordHash = await bcrypt.hash(password, 12);
  await fs.writeFile(
    CRED_FILE,
    JSON.stringify({ username, passwordHash }, null, 2),
    { mode: 0o600 }
  );
}

export async function verifyCredentials(username, password) {
  try {
    const raw = await fs.readFile(CRED_FILE, 'utf8');
    const { username: storedUser, passwordHash } = JSON.parse(raw);
    if (username !== storedUser) return false;
    return await bcrypt.compare(password, passwordHash);
  } catch {
    return false;
  }
}
