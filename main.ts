// Pump.fun 6h Paper Sprint entrypoint. The vendored SDK shim owns the
// agent-fun/replay/v2 wire; strategy.ts holds every trading decision.

import { runBot } from './vendor/makefun-bot.ts';
import { onBatch } from './strategy.ts';

await runBot({ onBatch });
