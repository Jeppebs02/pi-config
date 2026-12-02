// Child process for limiter.test.ts: takes N tokens from the shared bucket and reports grant times.
import { SharedLimiter } from "../src/limiter.ts";

const [dir, rps, n] = process.argv.slice(2);
const lim = new SharedLimiter({ dir, rps: Number(rps), maxWaitMs: 20000 });
const stamps: number[] = [];
for (let i = 0; i < Number(n); i++) {
  const ids = await lim.take(1);
  stamps.push(Date.now());
  await lim.leave(ids);
}
console.log(JSON.stringify(stamps));
