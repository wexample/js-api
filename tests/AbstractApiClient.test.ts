// The client waits for data its remote says it is computing (202 with a
// `Retry-After`): asked again until it is there, a write never; given up
// once `computingWait` has passed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./hooks.mjs', import.meta.url);

const { default: AbstractApiClient } = await import('../src/Common/AbstractApiClient.ts');

class Client extends AbstractApiClient {
  constructor(options = {}) {
    super(options);
  }
}

function serve(
  answers: Array<{ status: number; retryAfter?: string; entity?: string; body?: unknown }>
) {
  const asked: string[] = [];

  globalThis.fetch = (async (request: Request) => {
    asked.push(request.method);
    const answer = answers.shift() ?? { status: 200, body: { data: 'late' } };
    const headers = new Headers({ 'Content-Type': 'application/json' });

    if (answer.retryAfter !== undefined) {
      headers.set('Retry-After', answer.retryAfter);
    }
    if (answer.entity !== undefined) {
      headers.set('X-Computed-Entity', answer.entity);
    }

    return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status, headers });
  }) as typeof fetch;

  return asked;
}

test('a read being computed is asked again until it is there', async () => {
  const asked = serve([
    { status: 202, retryAfter: '0' },
    { status: 202, retryAfter: '0' },
    { status: 200, body: { data: 42 } },
  ]);
  const body = await new Client()
    .get({ path: 'http://remote.test/_api/computed-data/fleet' })
    .json();

  assert.deepEqual(body, { data: 42 });
  assert.equal(asked.length, 3);
});

test('a write answered 202 was accepted: nothing waited for', async () => {
  const asked = serve([{ status: 202, retryAfter: '0', body: { accepted: true } }]);
  const body = await new Client().post({ path: 'http://remote.test/_api/import' }).json();

  assert.deepEqual(body, { accepted: true });
  assert.equal(asked.length, 1);
});

test('a 202 saying nothing of when is an answer like any other', async () => {
  const asked = serve([{ status: 202, body: { queued: true } }]);

  assert.deepEqual(await new Client().get({ path: 'http://remote.test/_api/queue' }).json(), {
    queued: true,
  });
  assert.equal(asked.length, 1);
});

test('waiting longer than the client may is given up, said as such', async () => {
  serve([{ status: 202, retryAfter: '5' }]);

  await assert.rejects(
    new Client({ computingWait: 1 })
      .get({ path: 'http://remote.test/_api/computed-data/fleet' })
      .json(),
    /Still being computed/
  );
});

test('a read computed elsewhere is asked again as soon as its entity is told updated', async () => {
  const watched: Array<{ entityName: string; id: string }> = [];
  serve([
    { status: 202, retryAfter: '30', entity: 'strategy-simulation/01a2' },
    { status: 200, body: { data: 'told' } },
  ]);
  const client = new Client();
  let signal: AbortSignal | null = null;
  client.setComputingWatcher(async (entity, ended) => {
    watched.push(entity);
    signal = ended;
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  const started = Date.now();
  const answer = await client.get({ path: 'http://api/computed' }).json<{ data: string }>();

  assert.equal(answer.data, 'told');
  assert.deepEqual(watched, [{ entityName: 'strategy-simulation', id: '01a2' }]);
  assert.ok(Date.now() - started < 1000, 'asked again when told, not after the Retry-After');
  assert.equal(signal?.aborted, true, 'what it listened to let go');
});

test('each request sent is told as it leaves and as it ends, a computation asked again its own', async () => {
  serve([
    { status: 202, retryAfter: '0' },
    { status: 200, body: { data: 1 } },
  ]);
  const told: string[] = [];
  const client = new Client();
  client.setActivityListener(({ type, method }) => told.push(`${type} ${method}`));

  await client.get({ path: 'http://api/traffic' }).json();

  assert.deepEqual(told, ['start GET', 'end GET', 'start GET', 'end GET']);
});
