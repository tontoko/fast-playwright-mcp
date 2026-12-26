import { connectableContextFactories } from '../src/browser-context-factory.js';
import { resolveConfig } from '../src/config.js';
import { expect, test } from './fixtures.js';

test('connectable factories expose configured browser modes', () => {
  const names = (config: Parameters<typeof resolveConfig>[0]) =>
    connectableContextFactories(resolveConfig(config)).map(({ name }) => name);

  expect(names({})).toEqual(['persistent', 'isolated']);
  expect(names({ browser: { isolated: true } })).toEqual([
    'isolated',
    'persistent',
  ]);
  expect(names({ browser: { cdpEndpoint: 'http://127.0.0.1:9222' } })).toEqual([
    'cdp',
    'isolated',
    'persistent',
  ]);
});

test('browser_connect switches from extension when combined with --extension', async ({
  startClient,
  server,
}) => {
  const { client } = await startClient({
    args: ['--extension', '--connect-tool'],
  });

  expect((await client.listTools()).tools.map((tool) => tool.name)).toContain(
    'browser_connect'
  );

  expect(
    await client.callTool({
      name: 'browser_connect',
      arguments: { name: 'isolated' },
    })
  ).toHaveResponse({
    result: 'Successfully changed connection method.',
  });

  expect(
    await client.callTool({
      name: 'browser_navigate',
      arguments: { url: server.HELLO_WORLD },
    })
  ).toHaveResponse({
    pageState: expect.stringContaining('Hello, world!'),
  });
});

test('browser_connect switches from isolated to the configured CDP browser', async ({
  startClient,
  cdpServer,
  server,
}) => {
  const browserContext = await cdpServer.start();
  const { client } = await startClient({
    args: ['--connect-tool', `--cdp-endpoint=${cdpServer.endpoint}`],
  });

  expect(
    await client.callTool({
      name: 'browser_connect',
      arguments: { name: 'isolated' },
    })
  ).toHaveResponse({
    result: 'Successfully changed connection method.',
  });

  expect(
    await client.callTool({
      name: 'browser_navigate',
      arguments: { url: server.HELLO_WORLD },
    })
  ).toHaveResponse({
    pageState: expect.stringContaining('Hello, world!'),
  });

  expect(
    await client.callTool({
      name: 'browser_connect',
      arguments: { name: 'cdp' },
    })
  ).toHaveResponse({
    result: 'Successfully changed connection method.',
  });

  expect(
    await client.callTool({
      name: 'browser_navigate',
      arguments: { url: server.HELLO_WORLD },
    })
  ).toHaveResponse({
    pageState: expect.stringContaining('Hello, world!'),
  });
  expect(browserContext.pages()).toHaveLength(1);
  expect(browserContext.pages()[0].url()).toBe(server.HELLO_WORLD);

  await browserContext.pages()[0]?.close();
});
