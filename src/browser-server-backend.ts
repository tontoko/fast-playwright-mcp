import { fileURLToPath } from 'node:url';
import type {
  Resource,
  ResourceContents,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  dashboardResources,
  readDashboardResource,
} from './apps/dashboard/resource.js';
import {
  type BrowserContextFactory,
  createCdpContextFactory,
  createLocalContextFactory,
  type LocalConnectionMode,
} from './browser-context-factory.js';
import type { FullConfig } from './config.js';
import { Context } from './context.js';
import type * as mcpServer from './mcp/server.js';
import { Response } from './response.js';
import { SessionLog } from './session-log.js';
import type { ToolRegistry } from './tools/catalog/registry.js';
import { ToolVisibility } from './tools/catalog/visibility.js';
import type { AnyTool } from './tools/tool.js';
import { defineTool } from './tools/tool.js';
import { createToolRegistry } from './tools.js';
import { browserServerBackendDebug, logUnhandledError } from './utils/log.js';
import { packageJSON } from './utils/package.js';

type NonEmptyArray<T> = [T, ...T[]];
export type FactoryList = NonEmptyArray<BrowserContextFactory>;

type ConnectionSelection = {
  factory: BrowserContextFactory;
  name: string;
  cdpPort?: number;
  cdpEndpoint?: string;
};

const DISALLOWED_GATEWAY_TARGETS = new Set([
  'browser_tools',
  'browser_query',
  'browser_execute',
  'browser_batch_execute',
]);

type ToolListServer = mcpServer.Server & {
  sendToolListChanged?: () => Promise<void>;
};

export class BrowserServerBackend implements mcpServer.ServerBackend {
  name = 'Playwright';
  version = packageJSON.version;
  readonly supportsToolListChanges: boolean;
  readonly resources?: () => Resource[];
  readonly readResource?: (uri: string) => Promise<ResourceContents[]>;

  private readonly _registry: ToolRegistry;
  private readonly _visibility: ToolVisibility;
  private _context: Context | undefined;
  private _sessionLog: SessionLog | undefined;
  private _server: mcpServer.Server | undefined;
  private readonly _config: FullConfig;
  private _browserContextFactory: BrowserContextFactory;
  private _activeConnectionName: string;
  private _activeCdpPort: number | undefined;
  private _activeCdpEndpoint: string | undefined;

  constructor(config: FullConfig, factories: FactoryList) {
    this._config = config;
    this._browserContextFactory = factories[0];
    this._activeConnectionName = factories[0].name;
    this._activeCdpEndpoint =
      factories[0].name === 'cdp' ? config.browser.cdpEndpoint : undefined;
    this._visibility = new ToolVisibility(config.toolProfile);
    this.supportsToolListChanges = config.toolProfile !== 'full';
    if (config.capabilities?.includes('apps')) {
      this.resources = dashboardResources;
      this.readResource = readDashboardResource;
    }

    const extraTools =
      factories.length > 1 ? [this._defineContextSwitchTool(factories)] : [];
    this._registry = createToolRegistry(
      config,
      {
        visibility: this._visibility,
        notifyChanged: () => this._notifyToolsChanged(),
        executeTarget: (name, args, expected, signal) =>
          this._executeTarget(name, args, expected, signal),
      },
      extraTools
    );
  }

  async initialize(server: mcpServer.Server): Promise<void> {
    this._server = server;
    const capabilities =
      server.getClientCapabilities() as mcpServer.ClientCapabilities;
    let rootPath: string | undefined;
    if (
      capabilities.roots &&
      (server.getClientVersion()?.name === 'Visual Studio Code' ||
        server.getClientVersion()?.name === 'Visual Studio Code - Insiders')
    ) {
      const { roots } = await server.listRoots();
      const firstRootUri = roots[0]?.uri;
      rootPath = firstRootUri
        ? fileURLToPath(new URL(firstRootUri))
        : undefined;
    }

    this._sessionLog = this._config.saveSession
      ? await SessionLog.create(this._config, rootPath)
      : undefined;
    this._context = new Context({
      tools: this._registry.registrations.map(({ tool }) => tool),
      config: this._config,
      browserContextFactory: this._browserContextFactory,
      sessionLog: this._sessionLog,
      clientInfo: { ...server.getClientVersion(), rootPath },
    });
  }

  tools(): mcpServer.ToolSchema[] {
    return this._visibility
      .visible(this._registry)
      .map(({ tool }) => tool.schema);
  }

  resolveTool(name: string): mcpServer.ToolSchema | undefined {
    return this._registry.get(name)?.tool.schema;
  }

  callTool(
    schema: mcpServer.ToolSchema,
    rawArguments: Record<string, unknown> | undefined,
    signal?: AbortSignal
  ): Promise<mcpServer.ToolResponse> {
    const registration = this._registry.get(schema.name);
    if (!registration) {
      throw new Error(`Tool not found: ${schema.name}`);
    }
    return this._executeRegistration(
      registration.tool,
      rawArguments,
      signal,
      true
    );
  }

  serverClosed() {
    Promise.all([this._context?.dispose(), this._sessionLog?.dispose()]).catch(
      logUnhandledError
    );
  }

  private _executeTarget(
    name: string,
    rawArguments: Record<string, unknown> | undefined,
    expected: 'readOnly' | 'action',
    signal?: AbortSignal
  ): Promise<mcpServer.ToolResponse> {
    if (DISALLOWED_GATEWAY_TARGETS.has(name)) {
      throw new Error(`Tool cannot be dispatched through a gateway: ${name}`);
    }
    const registration = this._registry.require(name);
    const effect = registration.tool.schema.type;
    if (expected === 'readOnly' && effect !== 'readOnly') {
      throw new Error(`browser_query only accepts read-only tools: ${name}`);
    }
    if (expected === 'action' && effect === 'readOnly') {
      throw new Error(`browser_execute requires an action tool: ${name}`);
    }
    return this._executeRegistration(
      registration.tool,
      rawArguments,
      signal,
      false
    );
  }

  private async _executeRegistration(
    tool: AnyTool,
    rawArguments: Record<string, unknown> | undefined,
    signal: AbortSignal | undefined,
    manageRunningState: boolean
  ): Promise<mcpServer.ToolResponse> {
    if (!this._context) {
      throw new Error('Context not initialized. Call initialize() first.');
    }

    const context = this._context;
    const parsedArguments = tool.schema.inputSchema.parse(rawArguments || {});
    const response = new Response(
      context,
      tool.schema.name,
      parsedArguments,
      parsedArguments.expectation
    );

    if (manageRunningState) {
      context.setRunningTool(true);
    }
    browserServerBackendDebug(`Executing tool: ${tool.schema.name}`);
    try {
      const rawResponse = await tool.handle(
        context,
        parsedArguments,
        response,
        signal
      );
      if (rawResponse) {
        return context.redactToolResponse(rawResponse);
      }
      await response.finish();
      this._sessionLog?.logResponse(response);
      browserServerBackendDebug(
        `Tool ${tool.schema.name} completed successfully`
      );
    } catch (error: unknown) {
      browserServerBackendDebug(
        `Error executing tool ${tool.schema.name}:`,
        error
      );
      response.addError(String(error));
    } finally {
      if (manageRunningState) {
        context.setRunningTool(false);
      }
    }
    return response.serialize();
  }

  private async _notifyToolsChanged(): Promise<void> {
    const send = (this._server as ToolListServer | undefined)
      ?.sendToolListChanged;
    if (!send) {
      return;
    }
    try {
      await send.call(this._server);
    } catch (error) {
      browserServerBackendDebug(
        'Failed to notify the client about tool-list changes:',
        error
      );
    }
  }

  private _defineContextSwitchTool(factories: FactoryList): AnyTool {
    const factoryNames = [
      ...new Set([...factories.map((factory) => factory.name), 'cdp']),
    ] as [string, ...string[]];
    const factoryNameSchema = z.enum(factoryNames);
    return defineTool({
      capability: 'core',
      schema: {
        name: 'browser_connect',
        title: 'Connect to a browser context',
        description:
          'Switch between configured browser connection methods, launch Chromium with a local CDP port, or attach to a CDP endpoint at runtime.',
        inputSchema: z.object({
          name: factoryNameSchema.optional(),
          method: factoryNameSchema.optional(),
          cdpPort: z
            .number()
            .int()
            .min(1024)
            .max(65_535)
            .optional()
            .describe(
              'Fixed local CDP port: launches Chromium for persistent/isolated, or attaches to loopback CDP for cdp'
            ),
          cdpEndpoint: z
            .string()
            .min(1)
            .optional()
            .describe(
              'CDP endpoint URL to attach to when using the cdp connection method'
            ),
        }),
        type: 'action',
      },
      handle: async (_context, params, response) => {
        const selection = this._selectConnectionFactory(
          factories,
          params,
          response
        );
        if (!selection) {
          return;
        }
        if (!this._connectionChanged(selection)) {
          response.addResult('Successfully changed connection method.');
          return;
        }
        if (this._context?.currentTab() !== undefined) {
          response.addError(
            'Switching connection methods requires closing the current browser. Open tabs will be discarded. Ask the user for confirmation, then call browser_close first and repeat browser_connect.'
          );
          return;
        }
        await this._setContextFactory(selection.factory);
        this._activeConnectionName = selection.name;
        this._activeCdpPort = selection.cdpPort;
        this._activeCdpEndpoint = selection.cdpEndpoint;
        response.addResult('Successfully changed connection method.');
      },
    });
  }

  private _selectConnectionFactory(
    factories: FactoryList,
    params: {
      name?: string;
      method?: string;
      cdpPort?: number;
      cdpEndpoint?: string;
    },
    response: Response
  ): ConnectionSelection | undefined {
    if (params.name && params.method && params.name !== params.method) {
      response.addError(
        `Conflicting connection methods: name="${params.name}" and method="${params.method}"`
      );
      return;
    }
    const explicitName = params.name ?? params.method;
    const validationError = this._validateRuntimeCdpOptions(
      explicitName,
      params
    );
    if (validationError) {
      response.addError(validationError);
      return;
    }
    const requestedName = explicitName ?? factories[0].name;
    if (requestedName === 'cdp') {
      return this._selectCdpFactory(factories, params, response);
    }
    const selectedFactory =
      params.cdpPort !== undefined && this._isLocalConnectionMode(requestedName)
        ? createLocalContextFactory(this._config, requestedName, params.cdpPort)
        : factories.find((factory) => factory.name === requestedName);
    if (!selectedFactory) {
      response.addError(`Unknown connection method: ${requestedName}`);
      return;
    }
    return {
      factory: selectedFactory,
      name: requestedName,
      cdpPort: params.cdpPort,
    };
  }

  private _selectCdpFactory(
    factories: FactoryList,
    params: { cdpPort?: number; cdpEndpoint?: string },
    response: Response
  ): ConnectionSelection | undefined {
    const runtimeEndpoint =
      params.cdpEndpoint ??
      (params.cdpPort === undefined
        ? undefined
        : `http://127.0.0.1:${params.cdpPort}`);
    if (runtimeEndpoint !== undefined) {
      const configuredFactory =
        runtimeEndpoint === this._config.browser.cdpEndpoint
          ? factories.find((factory) => factory.name === 'cdp')
          : undefined;
      return {
        factory:
          configuredFactory ??
          createCdpContextFactory(this._config, runtimeEndpoint),
        name: 'cdp',
        cdpPort: params.cdpPort,
        cdpEndpoint: runtimeEndpoint,
      };
    }
    const configuredFactory = factories.find(
      (factory) => factory.name === 'cdp'
    );
    if (!configuredFactory) {
      response.addError(
        'CDP connection requires cdpPort, cdpEndpoint, or a configured --cdp-endpoint.'
      );
      return;
    }
    return {
      factory: configuredFactory,
      name: 'cdp',
      cdpEndpoint: this._config.browser.cdpEndpoint,
    };
  }

  private _validateRuntimeCdpOptions(
    name: string | undefined,
    params: { cdpPort?: number; cdpEndpoint?: string }
  ): string | undefined {
    if (params.cdpPort !== undefined && params.cdpEndpoint !== undefined) {
      return 'Specify either cdpPort or cdpEndpoint, not both.';
    }
    if (params.cdpPort !== undefined) {
      return this._validateCdpPortSelection(name);
    }
    if (params.cdpEndpoint !== undefined) {
      return this._validateCdpEndpointSelection(name);
    }
  }

  private _connectionChanged(selection: ConnectionSelection): boolean {
    if (selection.name !== this._activeConnectionName) {
      return true;
    }
    if (selection.name === 'cdp') {
      return selection.cdpEndpoint !== this._activeCdpEndpoint;
    }
    return selection.cdpPort !== this._activeCdpPort;
  }

  private _validateCdpPortSelection(
    name: string | undefined
  ): string | undefined {
    if (!name) {
      return 'Specify a connection method with cdpPort (persistent, isolated, or cdp).';
    }
    if (!this._isLocalConnectionMode(name) && name !== 'cdp') {
      return 'cdpPort is only supported for persistent, isolated, and cdp connection methods.';
    }
  }

  private _validateCdpEndpointSelection(
    name: string | undefined
  ): string | undefined {
    if (!name) {
      return 'Specify a connection method with cdpEndpoint (cdp).';
    }
    if (name !== 'cdp') {
      return 'cdpEndpoint is only supported for the cdp connection method.';
    }
  }

  private _isLocalConnectionMode(name: string): name is LocalConnectionMode {
    return name === 'persistent' || name === 'isolated';
  }

  private async _setContextFactory(newFactory: BrowserContextFactory) {
    if (this._context) {
      const options = {
        ...this._context.options,
        browserContextFactory: newFactory,
      };
      await this._context.dispose();
      this._context = new Context(options);
    }
    this._browserContextFactory = newFactory;
  }
}
