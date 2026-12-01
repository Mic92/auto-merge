import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const bundle = join(import.meta.dirname, '..', 'dist', 'index.js');

type Scenario = {
  // labels in the webhook payload
  payloadLabels: string[];
  // labels the API reports for the pull request
  apiLabels: string[];
  inputs?: Record<string, string>;
};

// Runs the bundled action against a fake GitHub API and returns what it
// printed and which requests it made.
const runAction = async ({ payloadLabels, apiLabels, inputs }: Scenario) => {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const reply = (status: number, data: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      if (req.url === '/graphql') {
        const mutation = body.includes('enablePullRequestAutoMerge');
        requests.push(mutation ? 'enableAutoMerge' : 'autoMergeAllowed');
        return reply(200, {
          data: mutation
            ? { enablePullRequestAutoMerge: { clientMutationId: null } }
            : { repository: { autoMergeAllowed: true } },
        });
      }
      requests.push(`${req.method} ${req.url}`);
      if (req.url === '/repos/owner/repo/pulls/1') {
        return reply(200, { labels: apiLabels.map((name) => ({ name })) });
      }
      reply(403, { message: 'Resource not accessible by integration' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  const dir = await mkdtemp(join(tmpdir(), 'auto-merge-'));
  const eventPath = join(dir, 'event.json');
  await writeFile(
    eventPath,
    JSON.stringify({
      pull_request: {
        number: 1,
        node_id: 'PR_1',
        head: { sha: 'abc' },
        labels: payloadLabels.map((name) => ({ name })),
      },
    }),
  );

  const allInputs: Record<string, string> = {
    'repo-token': 'token',
    approve: 'true',
    'use-auto-merge': 'true',
    merge: 'true',
    'merge-method': 'merge',
    'required-labels': 'dependencies,auto-merge',
    ...inputs,
  };
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [bundle], {
      env: {
        PATH: process.env.PATH,
        GITHUB_EVENT_NAME: 'pull_request_target',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_API_URL: `http://127.0.0.1:${port}`,
        ...Object.fromEntries(
          Object.entries(allInputs).map(([name, value]) => [
            `INPUT_${name.toUpperCase()}`,
            value,
          ]),
        ),
      },
    });
    return { stdout, requests };
  } finally {
    server.close();
  }
};

test('enables auto merge when the payload carries a required label', async () => {
  const { stdout, requests } = await runAction({
    payloadLabels: ['dependencies'],
    apiLabels: ['dependencies'],
  });
  assert.match(stdout, /Auto merge enabled/);
  assert.ok(requests.includes('enableAutoMerge'));
  assert.ok(!requests.includes('GET /repos/owner/repo/pulls/1'));
});

test('reads labels from the API when the payload has none yet', async () => {
  const { stdout, requests } = await runAction({
    payloadLabels: [],
    apiLabels: ['dependencies', 'rust'],
  });
  assert.match(stdout, /Auto merge enabled/);
  assert.ok(requests.includes('enableAutoMerge'));
});

test('skips pull requests that never get a required label', async () => {
  const { stdout, requests } = await runAction({
    payloadLabels: [],
    apiLabels: ['rust'],
  });
  assert.match(stdout, /PR does not have the required labels/);
  assert.ok(!requests.includes('enableAutoMerge'));
});

test('does not look up the user when approval is disabled', async () => {
  const { stdout, requests } = await runAction({
    payloadLabels: ['dependencies'],
    apiLabels: ['dependencies'],
    inputs: { approve: 'false' },
  });
  assert.match(stdout, /Auto merge enabled/);
  assert.ok(!requests.includes('GET /user'));
});
