/**
 * Entity-relationship diagrams of the indexer schema, generated from
 * `prisma/schema.prisma` (#469).
 *
 * The diagrams in `docs/database-schema.md` are rendered from the schema by
 * `npm run docs:er`, and `database-schema-docs.test.ts` regenerates them and
 * compares, so a column or relation cannot be added without the picture
 * following. The schema is parsed as text, as `data-dictionary.test.ts` does,
 * because importing the generated client would need `prisma generate` first.
 */

export type ErField = {
  name: string;
  /** Scalar or model type without the `?` / `[]` modifiers. */
  type: string;
  optional: boolean;
  list: boolean;
  id: boolean;
  unique: boolean;
  /** `fields`/`references` of a Prisma `@relation`, when the field has one. */
  relation: { fields: string[]; references: string[] } | null;
};

export type ErModel = {
  name: string;
  fields: ErField[];
};

/**
 * A column that names another table's key with no database foreign key
 * behind it. The read model is rebuilt from the ledger in event order, so a
 * receipt or event can arrive before the row it points at; these links are
 * checked by `verifyReferentialIntegrity()` and reconciliation instead of a
 * constraint. They are drawn dotted.
 */
export type LogicalReference = {
  from: string;
  column: string;
  to: string;
  key: string;
  /** Exactly one row on the `from` side per target row, not many. */
  oneToOne?: boolean;
};

export const LOGICAL_REFERENCES: readonly LogicalReference[] = [
  { from: 'Voucher', column: 'attestedBy', to: 'Attester', key: 'address' },
  { from: 'Receipt', column: 'voucherId', to: 'Voucher', key: 'id', oneToOne: true },
  { from: 'Receipt', column: 'providerAddress', to: 'Provider', key: 'address' },
  { from: 'ContractEvent', column: 'voucherId', to: 'Voucher', key: 'id' },
  { from: 'ContractEventArchive', column: 'voucherId', to: 'Voucher', key: 'id' },
  { from: 'ProviderStatusChange', column: 'providerAddress', to: 'Provider', key: 'address' },
  { from: 'ServicePriceChange', column: 'providerAddress', to: 'Provider', key: 'address' },
  { from: 'SponsorBudgetEvent', column: 'sponsorAddress', to: 'Sponsor', key: 'address' },
  { from: 'SponsorMatch', column: 'sponsorAddress', to: 'Sponsor', key: 'address' },
  {
    from: 'SponsorMatch',
    column: 'originalVoucherId',
    to: 'Voucher',
    key: 'id',
    oneToOne: true,
  },
  { from: 'SponsorMatch', column: 'matchedVoucherId', to: 'Voucher', key: 'id', oneToOne: true },
  { from: 'ReconcileMismatch', column: 'voucherId', to: 'Voucher', key: 'id', oneToOne: true },
  { from: 'WebhookDelivery', column: 'voucherId', to: 'Voucher', key: 'id' },
  { from: 'ProviderRating', column: 'providerAddress', to: 'Provider', key: 'address' },
  { from: 'ProviderRating', column: 'voucherId', to: 'Voucher', key: 'id' },
];

/**
 * The diagrams the document is split into. One picture of every table is too
 * dense to read, so each groups the tables a reader looks at together. Every
 * model must belong to exactly one group; `renderErDiagrams()` throws if the
 * schema grows a model no group names, which is what keeps the doc complete.
 */
export const ER_GROUPS: readonly { title: string; models: readonly string[] }[] = [
  {
    title: 'Core read model',
    models: ['Deployment', 'Provider', 'Service', 'Voucher', 'Receipt', 'Attester'],
  },
  {
    title: 'History and event log',
    models: [
      'Provider',
      'Voucher',
      'ContractEvent',
      'ContractEventArchive',
      'ProviderStatusChange',
      'ServicePriceChange',
      'ProviderRating',
      'GovernanceEvent',
    ],
  },
  {
    title: 'Matching-funding desk',
    models: ['Voucher', 'Sponsor', 'SponsorBudgetEvent', 'SponsorMatch'],
  },
  {
    title: 'Indexer operations and delivery',
    models: [
      'Voucher',
      'IndexerState',
      'FailedEvent',
      'ContractUpgrade',
      'UnhandledEvent',
      'ReconcileMismatch',
      'WebhookDelivery',
      'WebhookSubscription',
      'DailyStat',
      'FaucetDrip',
      'FeatureFlag',
      'DeadLetterEvent',
      'BackfillJob',
    ],
  },
  {
    // Who changed what: the operator trail (#436) and the append-only audit
    // log (#385). Neither references another table.
    title: 'Audit trails',
    models: ['AdminAuditLog', 'AuditLog'],
  },
];

function listOf(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

/** Parses every `model Name { ... }` block of a Prisma schema. */
export function parseModels(schema: string): ErModel[] {
  const models: ErModel[] = [];
  for (const match of schema.matchAll(/^model (\w+) \{$([\s\S]*?)^\}$/gm)) {
    const name = match[1]!;
    const fields: ErField[] = [];
    for (const rawLine of (match[2] ?? '').split('\n')) {
      // Drop `//` and `///` comments; block attributes (`@@index`) never
      // match the field pattern below.
      const line = rawLine.replace(/\s*\/\/.*$/, '');
      const m = line.match(/^ {2}(\w+)\s+(\w+)(\[\])?(\?)?(.*)$/);
      if (!m) continue;
      const attributes = m[5] ?? '';
      const relation = attributes.match(
        /@relation\([^)]*fields:\s*\[([^\]]*)\][^)]*references:\s*\[([^\]]*)\]/,
      );
      // `scripts/use-postgres.sh` lands the `// pg:decimal` amount columns as
      // `Decimal`; the diagrams show the logical type the API serves, as the
      // data dictionary does, so they are the same on either engine.
      const decimal = m[2] === 'Decimal' && rawLine.includes('// pg:decimal');
      fields.push({
        name: m[1]!,
        type: decimal ? 'String' : m[2]!,
        list: m[3] !== undefined,
        optional: m[4] !== undefined,
        id: /@id\b/.test(attributes),
        unique: /@unique\b/.test(attributes),
        relation: relation
          ? { fields: listOf(relation[1]), references: listOf(relation[2]) }
          : null,
      });
    }
    models.push({ name, fields });
  }
  return models;
}

type Edge = {
  parent: string;
  child: string;
  /** Mermaid cardinality, e.g. `||--o{`. */
  shape: string;
  label: string;
};

/** Enforced relations (Prisma `@relation`) and the logical references. */
function edgesOf(models: readonly ErModel[]): Edge[] {
  const byName = new Map(models.map((m) => [m.name, m]));
  const edges: Edge[] = [];
  for (const model of models) {
    for (const field of model.fields) {
      if (!field.relation) continue;
      const fkColumns = field.relation.fields;
      const fkOptional = fkColumns.some(
        (column) => model.fields.find((f) => f.name === column)?.optional,
      );
      const fkUnique =
        fkColumns.length === 1 && model.fields.find((f) => f.name === fkColumns[0])?.unique;
      // Parent side: exactly one, or zero-or-one when the foreign key is
      // nullable. Child side: zero-or-one when the key is unique.
      edges.push({
        parent: field.type,
        child: model.name,
        shape: `${fkOptional ? '|o' : '||'}--${fkUnique ? 'o|' : 'o{'}`,
        label: fkColumns.join(', '),
      });
    }
  }
  for (const ref of LOGICAL_REFERENCES) {
    const from = byName.get(ref.from);
    const to = byName.get(ref.to);
    const column = from?.fields.find((f) => f.name === ref.column);
    const key = to?.fields.find((f) => f.name === ref.key);
    if (!from || !to || !column || !key) {
      throw new Error(
        `Logical reference ${ref.from}.${ref.column} -> ${ref.to}.${ref.key} names a model or column the schema does not have`,
      );
    }
    edges.push({
      parent: ref.to,
      child: ref.from,
      shape: `|o..${ref.oneToOne ? 'o|' : 'o{'}`,
      label: `${ref.column} (not enforced)`,
    });
  }
  return edges;
}

/**
 * The PK/FK/UK markers Mermaid prints next to an attribute. `UK` is a
 * single-column `@unique` only: marking each column of a composite unique
 * would claim each is unique on its own.
 */
function keysOf(field: ErField, foreignKeys: ReadonlySet<string>): string {
  const keys: string[] = [];
  if (field.id) keys.push('PK');
  if (foreignKeys.has(field.name)) keys.push('FK');
  if (field.unique) keys.push('UK');
  return keys.join(', ');
}

function entityOf(model: ErModel, modelNames: ReadonlySet<string>): string {
  const foreignKeys = new Set<string>();
  for (const field of model.fields) {
    for (const column of field.relation?.fields ?? []) foreignKeys.add(column);
  }
  for (const ref of LOGICAL_REFERENCES) {
    if (ref.from === model.name) foreignKeys.add(ref.column);
  }
  const lines = model.fields
    // Relation fields are drawn as edges, not columns.
    .filter((field) => !modelNames.has(field.type))
    .map((field) => {
      const keys = keysOf(field, foreignKeys);
      const comment = field.optional ? ' "nullable"' : '';
      return `    ${field.type} ${field.name}${keys ? ` ${keys}` : ''}${comment}`;
    });
  return [`  ${model.name} {`, ...lines, '  }'].join('\n');
}

/**
 * One Mermaid `erDiagram` for a group of models. A model already drawn in an
 * earlier group (`drawn`) appears by name only: its relations still show, and
 * its columns are a scroll up rather than repeated in every picture.
 */
function diagramOf(
  models: readonly ErModel[],
  group: readonly string[],
  allNames: ReadonlySet<string>,
  drawn: Set<string>,
) {
  const inGroup = new Set(group);
  const entities = group
    .filter((name) => !drawn.has(name))
    .map((name) =>
      entityOf(
        models.find((m) => m.name === name)!,
        allNames,
      ),
    );
  for (const name of group) drawn.add(name);
  const edges = edgesOf(models)
    .filter((e) => inGroup.has(e.parent) && inGroup.has(e.child))
    .map((e) => `  ${e.parent} ${e.shape} ${e.child} : "${e.label}"`);
  return ['```mermaid', 'erDiagram', ...edges, ...entities, '```'].join('\n');
}

/**
 * Renders the Markdown body of the generated section: one heading and one
 * Mermaid diagram per group. Throws when a model is in no group or a group
 * names a model the schema does not have, so the document cannot drift.
 */
export function renderErDiagrams(schema: string): string {
  const models = parseModels(schema);
  const names = new Set(models.map((m) => m.name));
  const grouped = new Set(ER_GROUPS.flatMap((g) => g.models));
  const missing = [...names].filter((name) => !grouped.has(name));
  const unknown = [...grouped].filter((name) => !names.has(name));
  if (missing.length > 0 || unknown.length > 0) {
    throw new Error(
      `ER_GROUPS is out of step with the schema: missing ${missing.join(', ') || 'none'}; unknown ${unknown.join(', ') || 'none'}`,
    );
  }
  const drawn = new Set<string>();
  return ER_GROUPS.map(
    (group) => `### ${group.title}\n\n${diagramOf(models, group.models, names, drawn)}`,
  ).join('\n\n');
}

export const ER_BEGIN = '<!-- BEGIN GENERATED ER DIAGRAMS: npm run docs:er -->';
export const ER_END = '<!-- END GENERATED ER DIAGRAMS -->';

/** Replaces the generated section of `doc` with freshly rendered diagrams. */
export function spliceErDiagrams(doc: string, schema: string): string {
  const start = doc.indexOf(ER_BEGIN);
  const end = doc.indexOf(ER_END);
  if (start === -1 || end === -1 || end < start) {
    throw new Error('docs/database-schema.md is missing its generated-section markers');
  }
  return `${doc.slice(0, start + ER_BEGIN.length)}\n\n${renderErDiagrams(schema)}\n\n${doc.slice(end)}`;
}
