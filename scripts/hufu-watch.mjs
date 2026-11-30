#!/usr/bin/env node
import { runWatch } from '../src/watch.ts';

try {
  await runWatch(process.argv.slice(2));
} catch {
  // A standby watcher must not surface a non-zero status.
}
process.exit(0);
