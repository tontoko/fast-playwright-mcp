import { type AddressInfo, createServer } from 'node:net';
import {
  connectableContextFactories,
  createLocalContextFactory,
} from '../src/browser-context-factory.js';
import { resolveConfig } from '../src/config.js';
import { expect, test } from './fixtures.js';

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(address.port);
      });
    });
  });
}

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
    isError: true,
    result: expect.stringContaining(
      'Switching connection methods requires closing the current browser.'
    ),
  });
  expect(
    await client.callTool({
      name: 'browser_connect',
      arguments: { name: 'cdp' },
    })
  ).toHaveResponse({
    isError: true,
    result: expect.stringContaining(
      'Switching connection methods requires closing the current browser.'
    ),
  });
  await client.callTool({ name: 'browser_close' });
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

test('browser_connect attaches to a runtime CDP port without preconfigured endpoint', async ({
  startClient,
  cdpServer,
  server,
}) => {
  const browserContext = await cdpServer.start();
  const port = Number(new URL(cdpServer.endpoint).port);
  const { client } = await startClient({ args: ['--connect-tool'] });

  expect(
    await client.callTool({
      name: 'browser_connect',
      arguments: { name: 'cdp', cdpPort: port },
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

test('browser_connect attaches to a runtime CDP endpoint without preconfigured endpoint', async ({
  startClient,
  cdpServer,
  server,
}) => {
  const browserContext = await cdpServer.start();
  const { client } = await startClient({ args: ['--connect-tool'] });

  expect(
    await client.callTool({
      name: 'browser_connect',
      arguments: { name: 'cdp', cdpEndpoint: cdpServer.endpoint },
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

test('local context factories reject cdpPort for non-Chromium browsers', () => {
  const config = resolveConfig({ browser: { browserName: 'firefox' } });
  expect(() => createLocalContextFactory(config, 'persistent', 9222)).toThrow(
    'cdpPort is only supported for Chromium-based browsers'
  );
});

test('browser_connect validates runtime CDP options', async ({
  startClient,
}) => {
  const { client } = await startClient({ args: ['--connect-tool'] });

  expect(
    await client.callTool({
      name: 'browser_connect',
      arguments: { name: 'extension', cdpPort: 9222 },
    })
  ).toHaveResponse({
    isError: true,
    result: expect.stringContaining(
      'cdpPort is only supported for persistent, isolated, and cdp connection methods.'
    ),
  });

  expect(
    await client.callTool({
      name: 'browser_connect',
      arguments: { cdpPort: 9222 },
    })
  ).toHaveResponse({
    isError: true,
    result: expect.stringContaining(
      'Specify a connection method with cdpPort (persistent, isolated, or cdp).'
    ),
  });

  expect(
    await client.callTool({
      name: 'browser_connect',
      arguments: { name: 'persistent', cdpEndpoint: 'http://127.0.0.1:9222' },
    })
  ).toHaveResponse({
    isError: true,
    result: expect.stringContaining(
      'cdpEndpoint is only supported for the cdp connection method.'
    ),
  });

  expect(
    await client.callTool({
      name: 'browser_connect',
      arguments: { cdpEndpoint: 'http://127.0.0.1:9222' },
    })
  ).toHaveResponse({
    isError: true,
    result: expect.stringContaining(
      'Specify a connection method with cdpEndpoint (cdp).'
    ),
  });

  expect(
    await client.callTool({
      name: 'browser_connect',
      arguments: {
        name: 'cdp',
        cdpPort: 9222,
        cdpEndpoint: 'http://127.0.0.1:9222',
      },
    })
  ).toHaveResponse({
    isError: true,
    result: expect.stringContaining(
      'Specify either cdpPort or cdpEndpoint, not both.'
    ),
  });

  expect(
    await client.callTool({
      name: 'browser_connect',
      arguments: { name: 'cdp' },
    })
  ).toHaveResponse({
    isError: true,
    result: expect.stringContaining(
      'CDP connection requires cdpPort, cdpEndpoint, or a configured --cdp-endpoint.'
    ),
  });
});

test('browser_connect launches persistent browser with optional cdpPort', async ({
  startClient,
  server,
  mcpBrowser,
}) => {
  test.skip(
    !['chrome', 'msedge', 'chromium'].includes(mcpBrowser ?? ''),
    'CDP is only supported for Chromium-based browsers'
  );
  const port = await getFreePort();
  const { client } = await startClient({ args: ['--connect-tool'] });

  expect(
    await client.callTool({
      name: 'browser_connect',
      arguments: { name: 'persistent', cdpPort: port },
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

  const versionResponse = await fetch(`http://127.0.0.1:${port}/json/version`);
  expect(versionResponse.ok).toBe(true);

  expect(
    await client.callTool({
      name: 'browser_connect',
      arguments: { name: 'persistent' },
    })
  ).toHaveResponse({
    isError: true,
    result: expect.stringContaining(
      'Switching connection methods requires closing the current browser.'
    ),
  });
  await client.callTool({ name: 'browser_close' });
  expect(
    await client.callTool({
      name: 'browser_connect',
      arguments: { name: 'persistent' },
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

  await expect
    .poll(async () => {
      try {
        await fetch(`http://127.0.0.1:${port}/json/version`);
        return true;
      } catch {
        return false;
      }
    })
    .toBe(false);
});

test('browser_connect allows switching while the browser is closed', async ({
  startClient,
}) => {
  const { client } = await startClient({ args: ['--connect-tool'] });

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
      name: 'browser_connect',
      arguments: { name: 'persistent' },
    })
  ).toHaveResponse({
    result: 'Successfully changed connection method.',
  });
});
