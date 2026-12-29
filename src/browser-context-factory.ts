import { promises as fsPromises } from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { join as pathJoin } from 'node:path';
import {
  type Browser,
  type BrowserContext,
  type BrowserType,
  chromium,
  firefox,
  webkit,
} from 'playwright';
//
// @ts-expect-error - playwright-core does not publish types for its exported coreBundle entry.
import coreBundle from 'playwright-core/lib/coreBundle';

const { registryDirectory } = coreBundle.registry;

import type { FullConfig } from './config.js';
import { outputFile } from './config.js';
import { createHash } from './utils/guid.js';
import { browserDebug, logUnhandledError, testDebug } from './utils/log.js';

const MISSING_EXECUTABLE_PATTERN =
  /Executable doesn't exist at (?<path>[^\r\n]+)/u;

export function formatBrowserLaunchError(
  error: unknown,
  config: FullConfig
): Error {
  const normalized = error instanceof Error ? error : new Error(String(error));
  const missing = MISSING_EXECUTABLE_PATTERN.exec(normalized.message);
  if (!missing?.groups?.path) {
    return normalized;
  }
  const browser =
    config.browser.launchOptions.channel ?? config.browser.browserName;
  return new Error(
    `Browser "${browser}" is not installed. Expected executable at ${missing.groups.path}. ` +
      'Install the pinned Playwright browser or configure --executable-path.'
  );
}

function getBrowserType(browserName: string): BrowserType {
  switch (browserName) {
    case 'chromium':
      return chromium;
    case 'firefox':
      return firefox;
    case 'webkit':
      return webkit;
    default:
      throw new Error(`Unsupported browser: ${browserName}`);
  }
}

export function contextFactory(config: FullConfig): BrowserContextFactory {
  if (config.browser.remoteEndpoint) {
    return new RemoteContextFactory(config);
  }
  if (config.browser.cdpEndpoint) {
    return new CdpContextFactory(config);
  }
  if (config.browser.isolated) {
    return new IsolatedContextFactory(config);
  }
  return new PersistentContextFactory(config);
}

function cloneBrowserConfig(
  config: FullConfig,
  overrides: Partial<FullConfig['browser']>
): FullConfig {
  const { launchOptions, contextOptions } = config.browser;
  return {
    ...config,
    browser: {
      ...config.browser,
      ...overrides,
      launchOptions: {
        ...launchOptions,
        args: launchOptions.args ? [...launchOptions.args] : undefined,
      },
      contextOptions: { ...contextOptions },
    },
  };
}

const REMOTE_DEBUGGING_PORT_ARG_PATTERN = /^--remote-debugging-port(?:=.*)?$/u;

export type LocalConnectionMode = 'persistent' | 'isolated';

export function createLocalContextFactory(
  config: FullConfig,
  mode: LocalConnectionMode,
  cdpPort?: number
): BrowserContextFactory {
  if (cdpPort !== undefined && config.browser.browserName !== 'chromium') {
    throw new Error(
      'cdpPort is only supported for Chromium-based browsers (chrome, msedge, chromium).'
    );
  }
  const localConfig = cloneBrowserConfig(config, {
    remoteEndpoint: undefined,
    cdpEndpoint: undefined,
    isolated: mode === 'isolated',
  });
  if (cdpPort !== undefined) {
    const args = (localConfig.browser.launchOptions.args ?? []).filter(
      (arg) => !REMOTE_DEBUGGING_PORT_ARG_PATTERN.test(arg)
    );
    args.push(`--remote-debugging-port=${cdpPort}`);
    localConfig.browser.launchOptions.args = args;
  }
  return contextFactory(localConfig);
}

export function createCdpContextFactory(
  config: FullConfig,
  cdpEndpoint: string
): BrowserContextFactory {
  return contextFactory(
    cloneBrowserConfig(config, {
      remoteEndpoint: undefined,
      cdpEndpoint,
    })
  );
}

export function connectableContextFactories(
  config: FullConfig
): [BrowserContextFactory, ...BrowserContextFactory[]] {
  const factories: BrowserContextFactory[] = [];
  const add = (factory: BrowserContextFactory) => {
    if (!factories.some(({ name }) => name === factory.name)) {
      factories.push(factory);
    }
  };
  add(contextFactory(config));
  if (config.browser.cdpEndpoint) {
    add(
      contextFactory(
        cloneBrowserConfig(config, {
          remoteEndpoint: undefined,
          cdpEndpoint: config.browser.cdpEndpoint,
        })
      )
    );
  }
  add(createLocalContextFactory(config, 'isolated'));
  add(createLocalContextFactory(config, 'persistent'));
  return factories as [BrowserContextFactory, ...BrowserContextFactory[]];
}
export type ClientInfo = { name?: string; version?: string; rootPath?: string };
export interface BrowserContextFactory {
  readonly name: string;
  readonly description: string;
  createContext(
    clientInfo: ClientInfo,
    abortSignal: AbortSignal
  ): Promise<{
    browserContext: BrowserContext;
    close: () => Promise<void>;
    traceDir?: string;
  }>;
}
class BaseContextFactory implements BrowserContextFactory {
  readonly name: string;
  readonly description: string;
  readonly config: FullConfig;
  protected _browserPromise: Promise<Browser> | undefined;
  protected _tracesDir: string | undefined;
  constructor(name: string, description: string, config: FullConfig) {
    this.name = name;
    this.description = description;
    this.config = config;
  }
  protected _obtainBrowser(): Promise<Browser> {
    if (this._browserPromise) {
      return this._browserPromise;
    }
    testDebug(`obtain browser (${this.name})`);
    this._browserPromise = this._doObtainBrowser();
    this._browserPromise
      .then((browser) => {
        browser.on('disconnected', () => {
          this._browserPromise = undefined;
        });
      })
      .catch((error) => {
        browserDebug('Browser connection failed:', error);
        this._browserPromise = undefined;
      });
    return this._browserPromise;
  }
  protected _doObtainBrowser(): Promise<Browser> {
    throw new Error('Not implemented');
  }
  async createContext(clientInfo: ClientInfo): Promise<{
    browserContext: BrowserContext;
    close: () => Promise<void>;
    traceDir?: string;
  }> {
    if (this.config.saveTrace) {
      // The obtained browser is reused across contexts (HTTP sessions with
      // --isolated share this factory), and Playwright fixes the traces
      // directory at launch — keep the first directory for every context
      // instead of overwriting it per createContext call.
      this._tracesDir ??= await outputFile(
        this.config,
        clientInfo.rootPath,
        `traces-${Date.now()}`
      );
    }
    testDebug(`create browser context (${this.name})`);
    const browser = await this._obtainBrowser();
    const browserContext = await this._doCreateContext(browser);
    return {
      browserContext,
      close: () => this._closeBrowserContext(browserContext, browser),
      traceDir: this._tracesDir,
    };
  }
  protected _doCreateContext(_browser: Browser): Promise<BrowserContext> {
    throw new Error('Not implemented');
  }
  private async _closeBrowserContext(
    browserContext: BrowserContext,
    browser: Browser
  ) {
    testDebug(`close browser context (${this.name})`);
    if (browser.contexts().length === 1) {
      this._browserPromise = undefined;
    }
    await browserContext.close().catch(logUnhandledError);
    if (browser.contexts().length === 0) {
      testDebug(`close browser (${this.name})`);
      await browser.close().catch(logUnhandledError);
    }
  }
}
class IsolatedContextFactory extends BaseContextFactory {
  constructor(config: FullConfig) {
    super('isolated', 'Create a new isolated browser context', config);
  }
  protected override async _doObtainBrowser(): Promise<Browser> {
    await injectCdpPort(this.config.browser);
    const browserType = getBrowserType(this.config.browser.browserName);
    return browserType
      .launch({
        tracesDir: this._tracesDir,
        ...this.config.browser.launchOptions,
        handleSIGINT: false,
        handleSIGTERM: false,
      })
      .catch((error: unknown) => {
        throw formatBrowserLaunchError(error, this.config);
      });
  }
  protected override _doCreateContext(
    browser: Browser
  ): Promise<BrowserContext> {
    return browser.newContext(this.config.browser.contextOptions);
  }
}
class CdpContextFactory extends BaseContextFactory {
  constructor(config: FullConfig) {
    super('cdp', 'Connect to a browser over CDP', config);
  }
  protected override _doObtainBrowser(): Promise<Browser> {
    return chromium.connectOverCDP(this.config.browser.cdpEndpoint as string, {
      headers: this.config.browser.cdpHeaders,
      timeout: this.config.browser.cdpTimeout,
    });
  }
  protected override async _doCreateContext(
    browser: Browser
  ): Promise<BrowserContext> {
    return this.config.browser.isolated
      ? await browser.newContext()
      : browser.contexts()[0];
  }
}
class RemoteContextFactory extends BaseContextFactory {
  constructor(config: FullConfig) {
    super('remote', 'Connect to a browser using a remote endpoint', config);
  }
  protected override _doObtainBrowser(): Promise<Browser> {
    const url = new URL(this.config.browser.remoteEndpoint as string);
    url.searchParams.set('browser', this.config.browser.browserName);
    if (this.config.browser.launchOptions) {
      url.searchParams.set(
        'launch-options',
        JSON.stringify(this.config.browser.launchOptions)
      );
    }
    return getBrowserType(this.config.browser.browserName).connect(String(url));
  }
  protected override _doCreateContext(
    browser: Browser
  ): Promise<BrowserContext> {
    return browser.newContext();
  }
}
class PersistentContextFactory implements BrowserContextFactory {
  readonly config: FullConfig;
  readonly name = 'persistent';
  readonly description = 'Create a new persistent browser context';
  private readonly _userDataDirs = new Set<string>();
  private readonly _closingUserDataDirs = new Map<string, Promise<void>>();
  constructor(config: FullConfig) {
    this.config = config;
  }
  async createContext(clientInfo: ClientInfo): Promise<{
    browserContext: BrowserContext;
    close: () => Promise<void>;
    traceDir?: string;
  }> {
    await injectCdpPort(this.config.browser);
    testDebug('create browser context (persistent)');
    const userDataDir =
      this.config.browser.userDataDir ??
      (await this._createUserDataDir(clientInfo.rootPath));

    // Transport close notifications are asynchronous. Give a just-closed
    // session one event-loop turn to move its profile from active to closing,
    // then await that concrete close operation. A genuinely concurrent client
    // still receives the existing "use --isolated" error immediately after
    // the turn, without launching a second browser process against the profile.
    if (this._userDataDirs.has(userDataDir)) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const closingUserDataDir = this._closingUserDataDirs.get(userDataDir);
    if (closingUserDataDir) {
      await closingUserDataDir;
    }
    if (this._userDataDirs.has(userDataDir)) {
      throw new Error(
        `Browser is already in use for ${userDataDir}, use --isolated to run multiple instances of the same browser`
      );
    }

    let tracesDir: string | undefined;
    if (this.config.saveTrace) {
      tracesDir = await outputFile(
        this.config,
        clientInfo.rootPath,
        `traces-${Date.now()}`
      );
    }
    this._userDataDirs.add(userDataDir);
    testDebug('lock user data dir', userDataDir);
    const browserType = getBrowserType(this.config.browser.browserName);

    // Launch browser with retry logic using recursive approach
    const launchWithRetry = async (
      attempt: number
    ): Promise<{
      browserContext: BrowserContext;
      close: () => Promise<void>;
      traceDir?: string;
    }> => {
      if (attempt >= 5) {
        throw new Error(
          `Browser is already in use for ${userDataDir}, use --isolated to run multiple instances of the same browser`
        );
      }

      try {
        const browserContext = await browserType.launchPersistentContext(
          userDataDir,
          {
            tracesDir,
            ...this.config.browser.launchOptions,
            ...this.config.browser.contextOptions,
            handleSIGINT: false,
            handleSIGTERM: false,
          }
        );
        const close = () =>
          this._closeBrowserContext(browserContext, userDataDir);
        return { browserContext, close, traceDir: tracesDir };
      } catch (error: unknown) {
        if (
          error instanceof Error &&
          error.message.includes("Executable doesn't exist")
        ) {
          throw formatBrowserLaunchError(error, this.config);
        }
        if (
          error instanceof Error &&
          (error.message.includes('ProcessSingleton') ||
            error.message.includes('Invalid URL'))
        ) {
          // User data directory is already in use, retry after delay
          await new Promise((resolve) => setTimeout(resolve, 1000));
          return launchWithRetry(attempt + 1);
        }
        throw error;
      }
    };

    try {
      return await launchWithRetry(0);
    } catch (error) {
      this._userDataDirs.delete(userDataDir);
      testDebug('release user data dir after launch failure', userDataDir);
      throw error;
    }
  }
  private async _closeBrowserContext(
    browserContext: BrowserContext,
    userDataDir: string
  ) {
    testDebug('close browser context (persistent)');
    const closePromise = browserContext.close().catch((error) => {
      browserDebug('Failed to close browser context:', error);
    });
    this._userDataDirs.delete(userDataDir);
    this._closingUserDataDirs.set(userDataDir, closePromise);
    testDebug('release user data dir', userDataDir);
    try {
      await closePromise;
    } finally {
      if (this._closingUserDataDirs.get(userDataDir) === closePromise) {
        this._closingUserDataDirs.delete(userDataDir);
      }
    }
    testDebug('close browser context complete (persistent)');
  }
  private async _createUserDataDir(rootPath: string | undefined) {
    const dir = process.env.PWMCP_PROFILES_DIR_FOR_TEST ?? registryDirectory;
    const browserToken =
      this.config.browser.launchOptions?.channel ??
      this.config.browser?.browserName;
    // Hesitant putting hundreds of files into the user's workspace, so using it for hashing instead.
    const rootPathToken = rootPath ? `-${createHash(rootPath)}` : '';
    const result = pathJoin(dir, `mcp-${browserToken}${rootPathToken}`);
    await fsPromises.mkdir(result, { recursive: true });
    return result;
  }
}
async function injectCdpPort(browserConfig: FullConfig['browser']) {
  if (browserConfig.browserName === 'chromium') {
    (browserConfig.launchOptions as { cdpPort?: number }).cdpPort =
      await findFreePort();
  }
}
function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}
