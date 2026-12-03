// Child process for limiter.test.ts: takes N tokens from the shared bucket and prints the limiter's own
// grant times (its clock at the grant decision, via onGrant), not the times the awaits resolved.
import { SharedLimiter } from "../src/limiter.ts";

const [dir, rps, n] = process.argv.slice(2);
const grants: number[] = [];
const lim = new SharedLimiter({ dir, rps: Number(rps), maxWaitMs: 20000, onGrant: (t) => grants.push(t) });
for (let i = 0; i < Number(n); i++) {
  const ids = await lim.take(1);
  await lim.leave(ids);
}
console.log(JSON.stringify(grants));
