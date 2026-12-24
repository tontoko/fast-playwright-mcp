/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { expect, test } from './fixtures.js';

test('stitched aria frames', async ({ client, server }) => {
  server.setContent(
    '/frames.html',
    '<h1>Hello</h1><iframe src="/frame.html"></iframe><iframe src="/hidden.html" style="display: none;"></iframe>',
    'text/html'
  );
  server.setContent(
    '/frame.html',
    '<button>World</button><main><iframe src="/nested.html"></iframe></main>',
    'text/html'
  );
  server.setContent('/nested.html', '<p>Nested</p>', 'text/html');
  server.setContent(
    '/hidden.html',
    '<h1>Should be invisible</h1>',
    'text/html'
  );

  expect(
    await client.callTool({
      name: 'browser_navigate',
      arguments: {
        url: `${server.PREFIX}frames.html`,
      },
    })
  ).toHaveResponse({
    pageState: expect.stringContaining(`- generic [active] [ref=e1]:
  - heading "Hello" [level=1] [ref=e2]
  - iframe [ref=e3]:
    - /baseURI: ${server.PREFIX}frame.html
    - generic [ref=f1e1]:
      - button "World" [ref=f1e2]
      - main [ref=f1e3]:
        - iframe [ref=f1e4]:
          - /baseURI: ${server.PREFIX}nested.html
          - paragraph [ref=f3e2]: Nested
\`\`\``),
  });

  expect(
    await client.callTool({
      name: 'browser_click',
      arguments: {
        selectors: [{ ref: 'f1e2' }],
      },
    })
  ).toHaveResponse({
    code: `await page.locator('iframe').first().contentFrame().getByRole('button', { name: 'World' }).click();`,
  });
});
