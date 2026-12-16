// Startup, in an order that keeps the runtime check's diagnosis: nothing
// imported here loads a native module. The application, which does
// (better-sqlite3, node-pty), is imported only once the check has passed;
// a static import would fail first, with the raw loader error.
import { loadConfig } from './config.js';
import { runRuntimeCheck, formatRuntimeCheckFailures } from './runtime-check.js';

const config = loadConfig();

const failures = await runRuntimeCheck();
if (failures.length > 0) {
  console.error(formatRuntimeCheckFailures(failures));
  process.exit(1);
}

const { serve } = await import('./serve.js');
serve(config);
