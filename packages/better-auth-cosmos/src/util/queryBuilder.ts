import type { SqlParameter, SqlQuerySpec } from '@azure/cosmos';
import type { CleanedWhere } from 'better-auth/adapters';

interface QueryBuilderOptions {
  select?: string[];
  where?: CleanedWhere[];
  sortBy?: { field: string; direction: 'asc' | 'desc' };
  offset?: number;
  limit?: number;
  /**
   * Build a `SELECT VALUE COUNT(1)` query instead of returning documents.
   */
  countOnly?: boolean;
}

export const queryBuilder = ({ select = ['*'], where, sortBy, offset, limit, countOnly }: QueryBuilderOptions): SqlQuerySpec => {
  const parameters: SqlParameter[] = [];

  const addParameter = (value: unknown): string => {
    const name = `@p${parameters.length}`;
    parameters.push({ name, value: value as SqlParameter['value'] });
    return name;
  };

  // Group conditions by connector the same way better-auth's reference adapters
  // do: AND-connector conditions form one group, OR-connector conditions another,
  // and the two groups are AND-ed together — i.e. `(a AND b) AND (c OR d)`.
  // Parentheses are only emitted when both groups are present, so the SQL is
  // unambiguous for mixed connectors without changing the all-AND / all-OR shape.
  const andConditions: string[] = [];
  const orConditions: string[] = [];
  for (const w of where ?? []) {
    (w.connector === 'OR' ? orConditions : andConditions).push(mapCondition(w, addParameter));
  }

  const andClause = andConditions.join(' AND ');
  const orClause = orConditions.join(' OR ');
  let whereClause = '';
  if (andConditions.length && orConditions.length) {
    whereClause = `(${andClause}) AND (${orClause})`;
  } else {
    whereClause = andClause || orClause;
  }

  const columns = select.length === 1 && select.at(0) === '*' ? '*' : select.map(property).join(', ');

  let query = `SELECT ${countOnly ? 'VALUE COUNT(1)' : columns} FROM c${whereClause ? ` WHERE ${whereClause}` : ''}${sortBy ? ` ORDER BY ${property(sortBy.field)} ${sortBy.direction}` : ''}`;

  // Handle pagination
  // offset/limit are interpolated into the query text (Cosmos has no parameter
  // binding for these), so they must be validated as non-negative integers.
  const safeOffset = offset === undefined ? undefined : assertNonNegativeInteger(offset, 'offset');
  const safeLimit = limit === undefined ? undefined : assertNonNegativeInteger(limit, 'limit');

  // If limit is provided, always include OFFSET (default 0) and LIMIT
  // If only offset is provided, include OFFSET and LIMIT 0
  if (safeLimit !== undefined) {
    query += ` OFFSET ${safeOffset ?? 0} LIMIT ${safeLimit}`;
  } else if (safeOffset !== undefined && safeOffset > 0) {
    query += ` OFFSET ${safeOffset} LIMIT 0`;
  }

  return { query: query.trim(), parameters };
};

/**
 * Names that may go into the query text. Cosmos DB cannot bind identifiers as parameters, and a `"`
 * or `\` in a name would end the quoted property early, so anything else is refused.
 */
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * A document property in Cosmos DB SQL. Always bracket-quoted: Cosmos DB reserves words such as
 * `value` (a field of better-auth's `verification` model), `order` or `select`, and `c.value` is a
 * syntax error. The adapter checks names against the model's schema fields before they get here
 * (models outside the schema are not checked there); this check holds for every name regardless.
 */
const property = (field: string): string => {
  if (!IDENTIFIER.test(field)) {
    throw new Error(`Invalid field name ${JSON.stringify(field)}: expected letters, digits, "_" or "$", not starting with a digit`);
  }
  return `c["${field}"]`;
};

const assertNonNegativeInteger = (value: number, name: string): number => {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid ${name}: expected a non-negative integer, received ${value}`);
  }
  return value;
};

const mapCondition = (where: CleanedWhere, addParameter: (value: unknown) => string): string => {
  const field = property(where.field);
  if (where.operator === 'contains') {
    return `CONTAINS(${field}, ${addParameter(where.value)}, true)`;
  }
  if (where.operator === 'starts_with') {
    return `STARTSWITH(${field}, ${addParameter(where.value)}, true)`;
  }
  if (where.operator === 'ends_with') {
    return `ENDSWITH(${field}, ${addParameter(where.value)}, true)`;
  }
  if (where.operator === 'in' && Array.isArray(where.value)) {
    return `ARRAY_CONTAINS(${addParameter(where.value)}, ${field})`;
  }
  if (where.operator === 'not_in' && Array.isArray(where.value)) {
    return `NOT ARRAY_CONTAINS(${addParameter(where.value)}, ${field})`;
  }

  // Comparing against null with `=` / `!=` yields undefined in Cosmos SQL,
  // so null checks need the IS_NULL builtin instead. IS_NULL is false for a
  // property that is missing, and better-auth treats a missing optional field
  // as null (e.g. it rotates a refresh token with `where revoked = null` on a row
  // that was written without `revoked`), so a missing property counts as null.
  if (where.value === null) {
    if (where.operator === 'ne') {
      return `(IS_DEFINED(${field}) AND NOT IS_NULL(${field}))`;
    }
    return `(NOT IS_DEFINED(${field}) OR IS_NULL(${field}))`;
  }

  let mappedOperator: string;
  switch (where.operator) {
    case 'eq':
      mappedOperator = '=';
      break;
    case 'ne':
      mappedOperator = '!=';
      break;
    case 'lt':
      mappedOperator = '<';
      break;
    case 'lte':
      mappedOperator = '<=';
      break;
    case 'gt':
      mappedOperator = '>';
      break;
    case 'gte':
      mappedOperator = '>=';
      break;
    default:
      mappedOperator = '=';
      break;
  }

  // Cosmos SQL yields undefined for `!=` against a missing or null property (different types),
  // which would leave those rows out. Missing counts as null, and null is not equal to a value.
  if (mappedOperator === '!=') {
    return `(NOT IS_DEFINED(${field}) OR IS_NULL(${field}) OR ${field} != ${addParameter(where.value)})`;
  }

  return `${field} ${mappedOperator} ${addParameter(where.value)}`;
};
