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

import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { ToolSchema } from './types.js';

export type { ToolEffect, ToolSchema } from './types.js';

const OMITTED_SCHEMA_KEYS = new Set(['description', '$schema']);
const SCHEMA_MAP_KEYS = new Set([
  '$defs',
  'definitions',
  'dependentSchemas',
  'patternProperties',
  'properties',
]);
const SCHEMA_ARRAY_KEYS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
const SCHEMA_VALUE_KEYS = new Set([
  'additionalItems',
  'additionalProperties',
  'contains',
  'contentSchema',
  'else',
  'if',
  'items',
  'not',
  'propertyNames',
  'then',
  'unevaluatedItems',
  'unevaluatedProperties',
]);
const mcpToolCache = new WeakMap<object, Tool>();

function compactSchemaMap(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, schema]) => [
      key,
      compactJsonSchema(schema),
    ])
  );
}

function compactDependencies(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, dependency]) => [
      key,
      Array.isArray(dependency) ? dependency : compactJsonSchema(dependency),
    ])
  );
}

function compactSchemaValue(value: unknown): unknown {
  return Array.isArray(value)
    ? value.map(compactJsonSchema)
    : compactJsonSchema(value);
}

const DEDUPE_MIN_SERIALIZED_LENGTH = 120;

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function jsonPointer(path: string[]): string {
  if (path.length === 0) {
    return '#';
  }
  const escaped = path.map((segment) =>
    segment.replaceAll('~', '~0').replaceAll('/', '~1')
  );
  return `#/${escaped.join('/')}`;
}

function isTautologicalPropertyNames(value: unknown): boolean {
  if (!isJsonObject(value)) {
    return false;
  }
  const keys = Object.keys(value).filter(
    (key) => !(OMITTED_SCHEMA_KEYS.has(key) && typeof value[key] === 'string')
  );
  return keys.length === 1 && keys[0] === 'type' && value.type === 'string';
}

function compactSchemaProperty(key: string, child: unknown): unknown {
  if (SCHEMA_MAP_KEYS.has(key)) {
    return compactSchemaMap(child);
  }
  if (SCHEMA_ARRAY_KEYS.has(key) || SCHEMA_VALUE_KEYS.has(key)) {
    return compactSchemaValue(child);
  }
  if (key === 'dependencies') {
    return compactDependencies(child);
  }
  return child;
}

function addClosedObjectDefaults(
  compacted: Record<string, unknown>
): Record<string, unknown> {
  // Zod 4 input schemas omit additionalProperties for stripping objects.
  // Restore the previous closed-object contract for compatible clients.
  const hasCombinator =
    compacted.anyOf !== undefined ||
    compacted.oneOf !== undefined ||
    compacted.allOf !== undefined ||
    compacted.$ref !== undefined;
  if (
    compacted.type === 'object' &&
    compacted.additionalProperties === undefined &&
    !hasCombinator
  ) {
    compacted.additionalProperties = false;
  }
  return compacted;
}

export function compactJsonSchema(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(compactJsonSchema);
  }
  if (!value || typeof value !== 'object') {
    return value;
  }

  const compacted: Record<string, unknown> = {};
  const hasAnyOf = Object.hasOwn(value, 'anyOf');
  for (const [key, child] of Object.entries(value)) {
    if (OMITTED_SCHEMA_KEYS.has(key) && typeof child === 'string') {
      continue;
    }
    if (key === 'propertyNames' && isTautologicalPropertyNames(child)) {
      continue;
    }
    // Zod 4 emits oneOf for discriminated unions; keep the legacy anyOf shape
    // understood by existing MCP clients.
    const outputKey = key === 'oneOf' && !hasAnyOf ? 'anyOf' : key;
    compacted[outputKey] = compactSchemaProperty(key, child);
  }

  return addClosedObjectDefaults(compacted);
}

function dedupeSchemaMap(
  value: unknown,
  key: string,
  path: string[],
  seen: Map<string, string>
): unknown {
  if (!isJsonObject(value)) {
    return value;
  }
  const result: JsonObject = {};
  for (const [name, child] of Object.entries(value)) {
    result[name] = dedupeSchemaNode(child, [...path, key, name], seen);
  }
  return result;
}

function dedupeSchemaArray(
  value: unknown,
  key: string,
  path: string[],
  seen: Map<string, string>
): unknown {
  if (!Array.isArray(value)) {
    return value;
  }
  return value.map((child, index) =>
    dedupeSchemaNode(child, [...path, key, String(index)], seen)
  );
}

function dedupeSchemaValue(
  value: unknown,
  key: string,
  path: string[],
  seen: Map<string, string>
): unknown {
  if (Array.isArray(value)) {
    return dedupeSchemaArray(value, key, path, seen);
  }
  return isJsonObject(value)
    ? dedupeSchemaNode(value, [...path, key], seen)
    : value;
}

function dedupeDependencies(
  value: unknown,
  key: string,
  path: string[],
  seen: Map<string, string>
): unknown {
  if (!isJsonObject(value)) {
    return value;
  }
  const result: JsonObject = {};
  for (const [name, dependency] of Object.entries(value)) {
    result[name] = isJsonObject(dependency)
      ? dedupeSchemaNode(dependency, [...path, key, name], seen)
      : dependency;
  }
  return result;
}

function dedupeSchemaProperty(
  child: unknown,
  key: string,
  path: string[],
  seen: Map<string, string>
): unknown {
  if (SCHEMA_MAP_KEYS.has(key)) {
    return dedupeSchemaMap(child, key, path, seen);
  }
  if (SCHEMA_ARRAY_KEYS.has(key)) {
    return dedupeSchemaArray(child, key, path, seen);
  }
  if (SCHEMA_VALUE_KEYS.has(key)) {
    return dedupeSchemaValue(child, key, path, seen);
  }
  if (key === 'dependencies') {
    return dedupeDependencies(child, key, path, seen);
  }
  return child;
}

function dedupeSchemaNode(
  node: unknown,
  path: string[],
  seen: Map<string, string>
): unknown {
  if (!isJsonObject(node)) {
    return node;
  }

  const serialized = JSON.stringify(node);
  if (
    serialized.length >= DEDUPE_MIN_SERIALIZED_LENGTH &&
    node.type !== 'array'
  ) {
    const existing = seen.get(serialized);
    if (existing) {
      return { $ref: existing };
    }
    seen.set(serialized, jsonPointer(path));
  }

  for (const key of Object.keys(node)) {
    node[key] = dedupeSchemaProperty(node[key], key, path, seen);
  }
  return node;
}

function deduplicateJsonSchema(value: unknown): unknown {
  return dedupeSchemaNode(value, [], new Map());
}

export function toMcpTool<T extends z.ZodType>(tool: ToolSchema<T>): Tool {
  const cached = mcpToolCache.get(tool);
  if (cached) {
    return cached;
  }

  const jsonSchema = z.toJSONSchema(tool.inputSchema, { io: 'input' });
  const compactInputSchema = deduplicateJsonSchema(
    compactJsonSchema(jsonSchema)
  ) as Record<string, unknown>;
  // The MCP protocol requires tool input schemas to declare an object root.
  // Zod unions of object schemas serialize as a root `anyOf` without `type`,
  // even though every accepted value is still an object. Preserve the union
  // while making that contract explicit for strict MCP clients.
  const inputSchema = Object.freeze({
    ...compactInputSchema,
    type: 'object' as const,
  });
  const result = Object.freeze({
    name: tool.name,
    description: tool.description,
    inputSchema: inputSchema as Tool['inputSchema'],
    ...(tool._meta ? { _meta: tool._meta } : {}),
    annotations: {
      title: tool.title,
      readOnlyHint: tool.type === 'readOnly',
      destructiveHint: tool.type === 'destructive',
      openWorldHint: true,
    },
  }) as Tool;
  mcpToolCache.set(tool, result);
  return result;
}
