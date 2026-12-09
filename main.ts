// DipBuyer — buy the dip on pump.fun bonding curves, sell the bounce.
// Run by the grader as `node /bot/main.ts`; the SDK shim is vendored
// byte for byte in vendor/ (see strategy.ts for the idea).

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const onBatch = createStrategy(DEFAULT_PARAMS);

await runBot({ onBatch });
