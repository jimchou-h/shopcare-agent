import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_DATABASE_PATH } from '../config.js';
import { decide, query } from './review.js';

const [command = 'summary', ...args] = process.argv.slice(2);
let db: DatabaseSync | undefined;
try {
  const databasePath = process.env.DATABASE_PATH?.trim() || DEFAULT_DATABASE_PATH;
  if (!existsSync(databasePath)) throw new Error('database_unavailable');
  db = new DatabaseSync(databasePath, { readOnly: !['review', 'verify'].includes(command) });
  db.exec('PRAGMA busy_timeout=2000');
  let result: unknown;
  if ((command === 'review' || command === 'verify') && args.length === 2) {
    const input: unknown = JSON.parse(args[1]!);
    if (!input || typeof input !== 'object' || !('state' in input) || (command === 'verify' ? input.state !== 'verified' : !['reproduced', 'inconclusive'].includes(String(input.state)))) throw new Error('invalid_command');
    result = decide(db, args[0]!, input);
  } else result = query(db, command, args);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} catch {
  process.stderr.write('feedback command failed: invalid input, unavailable record, or conflict\n');
  process.exitCode = 1;
} finally { db?.close(); }
