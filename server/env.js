// Reads settings from a `.env` file in the project folder, if there is one, so secrets like the
// Swiftly API key never have to be typed into the terminal or committed to git (.env is in .gitignore).
// Lines look like:  STRAETO_RT_KEY=abc123   (# starts a comment). Real environment variables win,
// so on Render you set the same names under Environment instead.
// This file must be imported before anything that reads process.env.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.env');

if (fs.existsSync(file)) {
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1); // allow KEY="value"
    if (process.env[key] === undefined) process.env[key] = value;
  }
}
