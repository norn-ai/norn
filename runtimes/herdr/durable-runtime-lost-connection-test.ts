// The connection is lost while an agent starts for an input: the input still reaches its conversation, in one agent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { points, herdrs, inputArrives, loseConnection } from '../../testing/durable-runtime-fixtures.ts';

for (const point of Object.keys(points))
  for (const [fate, then] of Object.entries(herdrs)) {
    // Whether a launch request that was lost on the way has reached herdr can only be told once herdr is another server. As long as it is
    // the same, the runtime does not launch again (see the test of the uncertain launch).
    if (point !== 'the launch reaches herdr' || fate !== 'herdr goes on')
      for (const client of ['goes on', 'restarts'])
        test(`an input gets its conversation in one agent when the connection is lost before ${point}, ${fate} and the client ${client}`, (t) =>
          inputArrives(t, (f) => {
            const reconnect = loseConnection(f, point);
            return async () => {
              assert.deepEqual(f.state.inputs, []);
              then(f);
              reconnect();
              if (client === 'restarts') await f.restart();
            };
          }));
  }
