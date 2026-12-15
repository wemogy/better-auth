import { normalTestSuite, testAdapter } from '@better-auth/test-utils/adapter';
import type { BetterAuthOptions } from 'better-auth';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCosmosAdapter, CosmosAdapter } from '../src';

// Mock the @azure/cosmos module
const mockDataStore: Record<string, unknown[]> = {};

vi.mock('@azure/cosmos', () => {
  const MockCosmosClient = class {
    databases: unknown;
    constructor() {
      // Don't reset here - let beforeEach handle it

      this.databases = {
        createIfNotExists: vi.fn().mockResolvedValue({
          database: {
            container: vi.fn().mockImplementation((containerName: string) => {
              if (!mockDataStore[containerName]) {
                mockDataStore[containerName] = [];
              }

              const containerMock = {
                items: {
                  create: vi.fn().mockImplementation(async (item: unknown) => {
                    const itemRecord = item as Record<string, unknown>;
                    const resource = { ...itemRecord, id: itemRecord.id || `mock-${Date.now()}-${Math.random()}` };
                    mockDataStore[containerName].push(resource);
                    return { resource };
                  }),
                  upsert: vi.fn().mockImplementation(async (item: unknown) => {
                    const itemRecord = item as Record<string, unknown>;
                    const index = mockDataStore[containerName].findIndex((i: unknown) => (i as Record<string, unknown>).id === itemRecord.id);
                    if (index >= 0) {
                      mockDataStore[containerName][index] = {
                        ...(mockDataStore[containerName][index] as Record<string, unknown>),
                        ...itemRecord,
                      };
                    } else {
                      mockDataStore[containerName].push({
                        ...itemRecord,
                        id: itemRecord.id || `mock-${Date.now()}-${Math.random()}`,
                      });
                    }
                    const resource = mockDataStore[containerName].find((i: unknown) => (i as Record<string, unknown>).id === itemRecord.id) || item;
                    return { resource };
                  }),
                  query: vi.fn().mockImplementation((querySpec: unknown) => {
                    // Parse SQL query and filter results
                    if (!mockDataStore[containerName]) {
                      mockDataStore[containerName] = [];
                    }
                    let filtered = [...mockDataStore[containerName]];

                    // Handle both string queries and SqlQuerySpec objects
                    let sql = '';
                    const params: Record<string, unknown> = {};
                    if (typeof querySpec === 'string') {
                      sql = querySpec;
                    } else if (querySpec && typeof (querySpec as Record<string, unknown>).query === 'string') {
                      const spec = querySpec as { query: string; parameters?: { name: string; value: unknown }[] };
                      sql = spec.query;
                      for (const p of spec.parameters ?? []) {
                        params[p.name] = p.value;
                      }
                    }

                    // Evaluate a single condition fragment (e.g. "c.field >= @p0") against an item
                    const evalFragment = (fragment: string, item: Record<string, unknown>): boolean => {
                      const trimmed = fragment.trim();

                      const definedOrNullMatch = trimmed.match(/^(NOT\s+)?(IS_DEFINED|IS_NULL)\(c\["(\w+)"\]\)$/i);
                      if (definedOrNullMatch) {
                        const [, not, fn, field] = definedOrNullMatch;
                        // Like Cosmos DB: IS_NULL is false for a missing property.
                        const holds = fn.toUpperCase() === 'IS_DEFINED' ? field in item : item[field] === null;
                        return not ? !holds : holds;
                      }

                      const arrayContainsMatch = trimmed.match(/^(NOT\s+)?ARRAY_CONTAINS\((@\w+),\s*c\["(\w+)"\]\)$/i);
                      if (arrayContainsMatch) {
                        const [, not, param, field] = arrayContainsMatch;
                        const values = (params[param] as unknown[]) ?? [];
                        const contained = values.some(v => String(v) === String(item[field]));
                        return not ? !contained : contained;
                      }

                      const stringFnMatch = trimmed.match(/^(CONTAINS|STARTSWITH|ENDSWITH)\(c\["(\w+)"\],\s*(@\w+)(?:,\s*true)?\)$/i);
                      if (stringFnMatch) {
                        const [, fn, field, param] = stringFnMatch;
                        if (item[field] === null || item[field] === undefined) {
                          return false;
                        }
                        const haystack = String(item[field]).toLowerCase();
                        const needle = String(params[param]).toLowerCase();
                        if (fn.toUpperCase() === 'CONTAINS') return haystack.includes(needle);
                        if (fn.toUpperCase() === 'STARTSWITH') return haystack.startsWith(needle);
                        return haystack.endsWith(needle);
                      }

                      const comparisonMatch = trimmed.match(/^c\["(\w+)"\]\s*(>=|<=|!=|=|>|<)\s*(@\w+)$/);
                      if (comparisonMatch) {
                        const [, field, operator, param] = comparisonMatch;
                        if (field.startsWith('_')) {
                          // Cosmos DB answers a condition on its system properties (`c["_rid"] = @p`) with 400.
                          throw new Error(`Mock Cosmos refuses a condition on the system property ${field}`);
                        }
                        const itemValue = item[field];
                        const paramValue = params[param];
                        switch (operator) {
                          case '=':
                            return itemValue === paramValue || String(itemValue) === String(paramValue);
                          case '!=':
                            // Like Cosmos DB: a comparison with a missing or null property is undefined, so the row does not match.
                            if (itemValue === undefined || itemValue === null) return false;
                            return !(itemValue === paramValue || String(itemValue) === String(paramValue));
                          case '>':
                            return itemValue !== undefined && itemValue !== null && (itemValue as never) > (paramValue as never);
                          case '>=':
                            return itemValue !== undefined && itemValue !== null && (itemValue as never) >= (paramValue as never);
                          case '<':
                            return itemValue !== undefined && itemValue !== null && (itemValue as never) < (paramValue as never);
                          case '<=':
                            return itemValue !== undefined && itemValue !== null && (itemValue as never) <= (paramValue as never);
                          default:
                            return false;
                        }
                      }

                      // Unknown fragment: throw rather than silently dropping the row.
                      // If the queryBuilder output format drifts (new operator,
                      // changed shape), this surfaces loudly instead of letting
                      // affected rows vanish and a test pass for the wrong reason.
                      throw new Error(`Mock query engine could not parse WHERE fragment: ${JSON.stringify(fragment)}`);
                    };

                    if (sql) {
                      // Parse SELECT clause to determine which fields to return
                      const selectMatch = sql.match(/SELECT\s+(.+?)\s+FROM/i);
                      let selectFields: string[] | null = null;
                      if (selectMatch) {
                        const selectStr = selectMatch[1].trim();
                        if (selectStr !== '*') {
                          selectFields = selectStr.split(',').map(f => f.trim().replace(/^c\["(\w+)"\]$/, '$1'));
                        }
                      }

                      // Parse WHERE clause: OR splits branches, AND combines fragments within a branch
                      const whereMatch = sql.match(/WHERE\s+(.+?)(?:\s+ORDER BY|\s+OFFSET|\s+LIMIT|$)/i);
                      if (whereMatch) {
                        // Split at a top-level connector only, so parenthesized groups such as
                        // `(NOT IS_DEFINED(c["x"]) OR IS_NULL(c["x"]))` stay whole.
                        const splitTopLevel = (expr: string, connector: 'AND' | 'OR'): string[] => {
                          const parts: string[] = [];
                          let depth = 0;
                          let start = 0;
                          const separator = ` ${connector} `;
                          for (let i = 0; i < expr.length; i++) {
                            if (expr[i] === '(') depth++;
                            else if (expr[i] === ')') depth--;
                            else if (depth === 0 && expr.startsWith(separator, i)) {
                              parts.push(expr.slice(start, i));
                              start = i + separator.length;
                            }
                          }
                          parts.push(expr.slice(start));
                          return parts;
                        };
                        const wrapped = (expr: string): boolean => {
                          if (!expr.startsWith('(') || !expr.endsWith(')')) return false;
                          let depth = 0;
                          for (let i = 0; i < expr.length - 1; i++) {
                            if (expr[i] === '(') depth++;
                            else if (expr[i] === ')') depth--;
                            if (depth === 0) return false;
                          }
                          return true;
                        };
                        const evalExpr = (expr: string, item: Record<string, unknown>): boolean => {
                          const trimmed = expr.trim();
                          if (wrapped(trimmed)) return evalExpr(trimmed.slice(1, -1), item);
                          const ors = splitTopLevel(trimmed, 'OR');
                          if (ors.length > 1) return ors.some(part => evalExpr(part, item));
                          const ands = splitTopLevel(trimmed, 'AND');
                          if (ands.length > 1) return ands.every(part => evalExpr(part, item));
                          return evalFragment(trimmed, item);
                        };
                        filtered = filtered.filter(item => evalExpr(whereMatch[1], item as Record<string, unknown>));
                      }

                      // Parse ORDER BY
                      const orderByMatch = sql.match(/ORDER BY\s+c\["(\w+)"\]\s+(ASC|DESC)/i);
                      if (orderByMatch) {
                        const [, field, direction] = orderByMatch;
                        filtered.sort((a: unknown, b: unknown) => {
                          const aVal = (a as Record<string, unknown>)[field];
                          const bVal = (b as Record<string, unknown>)[field];
                          let comparison: number;
                          if (typeof aVal === 'number' && typeof bVal === 'number') {
                            comparison = aVal - bVal;
                          } else {
                            const aStr = String(aVal ?? '');
                            const bStr = String(bVal ?? '');
                            comparison = aStr < bStr ? -1 : aStr > bStr ? 1 : 0;
                          }
                          return direction.toUpperCase() === 'DESC' ? -comparison : comparison;
                        });
                      }

                      // Parse LIMIT and OFFSET (order matters - OFFSET before LIMIT in SQL)
                      const offsetMatch = sql.match(/OFFSET\s+(\d+)/i);
                      const limitMatch = sql.match(/LIMIT\s+(\d+)/i);
                      const offset = offsetMatch ? parseInt(offsetMatch[1], 10) : 0;
                      const limit = limitMatch ? parseInt(limitMatch[1], 10) : undefined;

                      // Apply offset first
                      if (offset > 0) {
                        filtered = filtered.slice(offset);
                      }
                      // Then apply limit
                      if (limit !== undefined && limit > 0) {
                        filtered = filtered.slice(0, limit);
                      }

                      // Handle SELECT VALUE COUNT(1) queries
                      if (/SELECT\s+VALUE\s+COUNT\(1\)\s+FROM/i.test(sql)) {
                        return {
                          fetchAll: vi.fn().mockResolvedValue({
                            resources: [filtered.length],
                          }),
                        };
                      }

                      // Apply SELECT field filtering
                      if (selectFields && selectFields.length > 0) {
                        filtered = filtered.map((item: unknown) => {
                          const itemRecord = item as Record<string, unknown>;
                          const selected: Record<string, unknown> = {};
                          selectFields!.forEach(field => {
                            if (field in itemRecord) {
                              selected[field] = itemRecord[field];
                            }
                          });
                          return selected;
                        });
                      }
                    }

                    return {
                      fetchAll: vi.fn().mockResolvedValue({
                        resources: filtered,
                      }),
                    };
                  }),
                },
                item: vi.fn().mockImplementation((id: string, _partitionKey?: string) => {
                  void _partitionKey;
                  return {
                    delete: vi.fn().mockImplementation(async () => {
                      const index = mockDataStore[containerName].findIndex((i: unknown) => (i as Record<string, unknown>).id === id);
                      if (index >= 0) {
                        mockDataStore[containerName].splice(index, 1);
                      }
                      return {};
                    }),
                  };
                }),
              };
              return containerMock;
            }),
            containers: {
              createIfNotExists: vi.fn().mockResolvedValue({}),
            },
          },
        }),
      };
    }
  };

  // Make it spyable
  const spyableMock = vi.fn().mockImplementation((...args) => new MockCosmosClient(...args));

  return {
    CosmosClient: spyableMock,
  };
});

// Build the adapter factory once; field/model mapping is derived from the
// better-auth options passed at each factory invocation, so reuse is safe.
const cosmosAdapterFactory = await buildCosmosAdapter({
  adapterId: 'cosmos-adapter',
  adapterName: 'Cosmos Adapter',
  dbCredentials: {
    endpoint: 'https://test.documents.azure.com:443/',
    key: 'test-key',
  },
  dbName: 'better-auth',
  usePlural: true,
  debugLogs: {
    isRunningAdapterTests: true, // Only log debug logs if a test fails.
  },
});

const { execute } = await testAdapter({
  adapter: () => cosmosAdapterFactory,
  runMigrations: () => {
    // No migrations needed: containers are created on adapter initialization
    // and the mocked Cosmos client stores data in memory.
  },
  additionalCleanups: () => {
    Object.keys(mockDataStore).forEach(key => {
      delete mockDataStore[key];
    });
  },
  tests: [normalTestSuite()],
});

execute();

/**
 * better-auth's atomic fallbacks (`consumeOne`, `incrementOne`) call the adapter instance itself,
 * with the model name the factory resolved (`verifications` here, as `usePlural` is on) and with the
 * keys of the row the adapter returned. This captures that instance so a test drives the same path.
 */
const rawAdapter = async (options: BetterAuthOptions = {}): Promise<{ adapter: CosmosAdapter; model: string }> => {
  const count = vi.spyOn(CosmosAdapter.prototype, 'count');
  try {
    await cosmosAdapterFactory(options).count({ model: 'verification' });
    return { adapter: count.mock.contexts[0] as CosmosAdapter, model: count.mock.calls[0][0].model };
  } finally {
    count.mockRestore();
  }
};

describe('field whitelist under the model names the factory passes', () => {
  beforeEach(() => {
    Object.keys(mockDataStore).forEach(key => {
      delete mockDataStore[key];
    });
  });

  it('rejects a field outside the schema when model names are plural', async () => {
    const { adapter, model } = await rawAdapter();
    expect(model).toBe('verifications');
    await expect(adapter.deleteMany({ model, where: [{ field: 'unknown', value: 'x', operator: 'eq', connector: 'AND' }] })).rejects.toThrow(
      /Unknown field "unknown"/,
    );
  });

  it('rejects a field outside the schema under a custom model name', async () => {
    const { adapter, model } = await rawAdapter({ verification: { modelName: 'oneTimeCode' } });
    expect(model).not.toBe('verification');
    await expect(adapter.findMany({ model, where: [{ field: 'unknown', value: 'x', operator: 'eq', connector: 'AND' }] })).rejects.toThrow(
      /Unknown field "unknown"/,
    );
  });

  it('rejects a field name that would break out of the quoted property', async () => {
    const { adapter, model } = await rawAdapter();
    const field = 'value"] = "x" OR true OR c["value';
    await expect(adapter.deleteMany({ model, where: [{ field, value: 'x', operator: 'eq', connector: 'AND' }] })).rejects.toThrow(/Unknown field/);
  });
});

describe('consuming a one-time row', () => {
  beforeEach(() => {
    Object.keys(mockDataStore).forEach(key => {
      delete mockDataStore[key];
    });
  });

  // What better-auth's consumeOne fallback does (password reset, e-mail verification, OTPs): read
  // the row, then delete it with one `eq` per field of the row it read, a missing optional field
  // compared as null.
  it('deletes exactly the row it read', async () => {
    const { adapter, model } = await rawAdapter({
      verification: {
        additionalFields: {
          note: { type: 'string', required: false },
          revokedAt: { type: 'date', required: false },
        },
      },
    });
    const cosmosFields = { _rid: 'rid', _self: 'self', _etag: '"etag"', _attachments: 'attachments/', _ts: 1, _lsn: 2 };
    const row = {
      id: 'v1',
      identifier: 'reset-password:token',
      value: 'user-1',
      expiresAt: '2030-01-01T00:00:00.000Z',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      note: null,
      // `revokedAt` is missing.
    };
    const sibling = { ...row, id: 'v2', value: 'user-2' };
    mockDataStore[model] = [
      { ...row, ...cosmosFields },
      { ...sibling, ...cosmosFields },
    ];

    const found = await adapter.findOne<Record<string, unknown>>({
      model,
      where: [{ field: 'identifier', value: row.identifier, operator: 'eq', connector: 'AND' }],
    });
    expect(found).toEqual(row);

    const where = [...Object.keys(found!), 'revokedAt'].map(field => ({
      field,
      value: (found![field] ?? null) as string | null,
      operator: 'eq' as const,
      connector: 'AND' as const,
    }));
    expect(await adapter.deleteMany({ model, where })).toBe(1);
    expect((mockDataStore[model] as { id: string }[]).map(({ id }) => id)).toEqual(['v2']);
  });
});

describe('ne against a value', () => {
  beforeEach(() => {
    Object.keys(mockDataStore).forEach(key => {
      delete mockDataStore[key];
    });
  });

  // A missing optional field counts as null, as for `eq null`, and null is not equal to a value.
  it('matches rows where the field is null or missing', async () => {
    const { adapter, model } = await rawAdapter({ verification: { additionalFields: { note: { type: 'string', required: false } } } });
    mockDataStore[model] = [
      { id: 'other', identifier: 'i', value: 'v', note: 'other' },
      { id: 'same', identifier: 'i', value: 'v', note: 'x' },
      { id: 'null', identifier: 'i', value: 'v', note: null },
      { id: 'missing', identifier: 'i', value: 'v' },
    ];

    const found = await adapter.findMany<{ id: string }>({ model, where: [{ field: 'note', value: 'x', operator: 'ne', connector: 'AND' }] });

    expect(found.map(({ id }) => id)).toEqual(['other', 'null', 'missing']);
  });
});
