import { s } from '@/util/escape';
import { extractManyToManyModels } from '@/util/extract-many-to-many-models';
import { UnReadonlyDeep } from '@/util/un-readonly-deep';
import {
  Attribute,
  BlockAttribute,
  Comment,
  createPrismaSchemaBuilder,
} from '@mrleebo/prisma-ast';
import {
  type DMMF,
  GeneratorError,
  type GeneratorOptions,
} from '@prisma/generator-helper';
import { packages } from './constants';
import {
  FileToGenerate,
  getAllTemplatesFromConfig,
  getCheckConstraintsFromDocs,
  getDeleteAction,
  getFieldForeignKeyField,
  getFieldTypeAndConfigFromDocs,
  getMaybeArrayFirstValue,
  getRelativePathWithoutExtension,
  getTSTypeModStrFromDocs,
  getUniqueIndexAttributeFileds,
  getUniqueIndexAttributeName,
  Index,
  interpolate,
  interpolateTemplates,
  mapValues,
  mapValuesFilterTruthy,
  Templates,
} from './utils';

function registerTsvectorFn() {
  pgImports.add('customType');
  constants.set(
    'tsvector',
    `const tsvector = customType<{ data: string }>({
  dataType() {
    return "tsvector";
  },
});`
  );
}

function registerPgSchema(tableSchema: string) {
  const schemaConstantName = `${tableSchema}Schema`;
  pgImports.add('pgSchema');
  constants.set(
    schemaConstantName,
    `const ${schemaConstantName} = pgSchema('${tableSchema}');`
  );
  return schemaConstantName;
}

function registerHstoreFn() {
  pgImports.add('customType');
  constants.set(
    'hstore',
    `const hstore = customType<{ data: string }>({
  dataType() {
    return "hstore";
  },
});`
  );
}

let typeImportsPath: string | undefined;
const pgImports = new Set<string>();
const pgTypeImports = new Set<string>();
const drizzleImports = new Set<string>();
const constants = new Map<string, string>();
pgImports.add('pgTable');

const modsRegExp = /@(\.[^(]+\(.*\))/g;

function getModsFromDocs(docs: string) {
  const mods: string[] = [];
  if (docs) {
    let result: RegExpExecArray | null;
    while ((result = modsRegExp.exec(docs)) !== null) {
      if (!result[1]) continue;
      mods.push(result[1]);
    }
  }
  if (mods.length) {
    // maybe there are sql in mods
    drizzleImports.add('sql');
  }
  return mods;
}

const dbSpecialTypes = {
  Uuid: {
    type: 'uuid',
    getConfig(attribute: Attribute) {},
  },
  SmallInt: {
    type: 'smallint',
    getConfig(attribute: Attribute) {},
  },
  Real: {
    type: 'real',
    getConfig(attribute: Attribute) {},
  },
  Timestamptz: {
    type: 'timestamp',
    getConfig(attribute: Attribute) {
      const config = {
        mode: 'date',
        withTimezone: true,
        precision: 6,
      };
      const precision = attribute.args?.find(
        ({ type }) => type === 'attributeArgument'
      )?.value;
      if (precision) {
        config.precision = Number(precision);
      }
      return config;
    },
  },
  VarChar: {
    type: 'varchar',
    getConfig(attribute: Attribute) {
      const length = attribute.args?.find(
        ({ type }) => type === 'attributeArgument'
      )?.value;
      if (!length) return;
      return {
        length: Number(length),
      };
    },
  },
};
function getDbSpecialTypeAndConfigStr(attributes: Attribute[]) {
  for (const [key, value] of Object.entries(dbSpecialTypes)) {
    const attr = attributes.find(
      ({ name, group }) => group === 'db' && name === key
    );
    if (!attr) continue;

    const config = value.getConfig?.(attr);
    return {
      type: value.type,
      config: config ? JSON.stringify(config) : undefined,
    };
  }
  return undefined;
}

const prismaToDrizzleType = (
  type: string,
  _defVal?: string | unknown[],
  docs?: DMMF.Field['documentation']
) => {
  const defVal =
    (Array.isArray(_defVal)
      ? _defVal.map((x) => JSON.stringify(x)).join(', ')
      : _defVal) ?? '';
  switch (type.toLowerCase()) {
    case 'real':
      pgImports.add('real');
      return `real()`;
    case 'varchar':
      pgImports.add('varchar');
      return `varchar(${defVal})`;
    case 'uuid':
      pgImports.add('uuid');
      return `uuid()`;
    case 'hstore':
      registerHstoreFn();
      return `hstore(${defVal})`;
    case 'tsvector':
      registerTsvectorFn();
      return `tsvector(${defVal})`;
    case 'geometry':
      pgImports.add('geometry');
      return `geometry(${defVal})`;
    case 'smallint':
      if (defVal === 'autoincrement') {
        pgImports.add('smallserial');
        return `smallserial()`;
      }

      pgImports.add('smallint');
      return `smallint()`;
    case 'bigint':
      if (defVal === 'autoincrement') {
        pgImports.add('bigserial');
        return `bigserial({ mode: 'number' })`;
      }

      pgImports.add('bigint');
      return `bigint({ mode: 'number' })`;
    case 'boolean':
      pgImports.add('boolean');
      return `boolean()`;
    case 'bytes':
      // Drizzle doesn't support it yet...
      throw new GeneratorError(
        "Drizzle ORM doesn't support binary data type for PostgreSQL"
      );
    case 'datetime':
    case 'timestamp':
      pgImports.add('timestamp');
      return `timestamp(${defVal})`;
    case 'decimal':
      pgImports.add('decimal');
      return `decimal({ precision: 65, scale: 30 })`;
    case 'float':
    case 'doublePrecision':
      pgImports.add('doublePrecision');
      return `doublePrecision()`;
    case 'json':
    case 'jsonb':
      pgImports.add('jsonb');
      return `jsonb()`;
    case 'int':
    case 'integer':
      if (defVal === 'autoincrement') {
        pgImports.add('serial');
        return `serial()`;
      }

      pgImports.add('integer');
      return `integer()`;
    case 'string':
    case 'text':
      pgImports.add('text');
      return `text()`;
    default:
      if (type.startsWith('imports.')) {
        return `${type}(${defVal})`;
      }
      return undefined;
  }
};

const addColumnModifiers = (
  field: UnReadonlyDeep<DMMF.Field>,
  column: string,
  fields: readonly DMMF.Field[],
  modelPostfix: string,
  attributes?: Attribute[]
) => {
  if (field.documentation) {
    const mods = getModsFromDocs(field.documentation);

    if (mods.some((mod) => mod.toLowerCase().includes('generated'))) {
      field.isGenerated = true;
    }

    mods.forEach((mod) => {
      column += mod;
    });

    const tsTypeMod = getTSTypeModStrFromDocs(field);
    column += tsTypeMod;
  }

  if (field.isList) column += `.array()`;
  if (field.isRequired) column += `.notNull()`;
  if (field.isId) column += `.primaryKey()`;
  if (field.isUnique) column += `.unique()`;

  if (field.default !== undefined) {
    const defVal = field.default;

    switch (typeof defVal) {
      case 'number':
      case 'string':
      case 'symbol':
      case 'boolean':
        column += `.default(${JSON.stringify(defVal)})`;
        break;
      case 'object':
        if (Array.isArray(defVal)) {
          column =
            column +
            `.default([${defVal.map((e) => JSON.stringify(e)).join(', ')}])`;
          break;
        }

        const value = defVal as {
          name: string;
          args: any[];
        };

        if (value.name === 'now') {
          column += `.defaultNow()`;
          break;
        }

        if (value.name === 'autoincrement') {
          break;
        }

        if (value.name === 'dbgenerated') {
          field.isGenerated = true;
          column += `.default(sql\`${s(value.args[0], '`')}\`)`;

          drizzleImports.add('sql');
          break;
        }

        if (/^uuid\([0-9]*\)$/.test(value.name)) {
          column += `.default(sql\`uuid()\`)`;

          drizzleImports.add('sql');
          break;
        }

        const stringified = `${value.name}${
          value.args.length
            ? '(' + value.args.map((e) => String(e)).join(', ') + ')'
            : value.name.endsWith(')')
            ? ''
            : '()'
        }`;
        const sequel = `sql\`${s(stringified, '`')}\``;

        drizzleImports.add('sql');
        column += `.default(${sequel})`;
        break;
    }
  }

  if (attributes?.some(({ name }) => name === 'updatedAt')) {
    column += '.defaultNow().$onUpdate(() => sql`now()`)';
  }

  const fkField = getFieldForeignKeyField(field, fields);
  if (fkField) {
    const { type, relationToFields } = fkField;
    if (relationToFields) {
      const deleteAction = getDeleteAction(fkField);
      const modelName = `${type}${modelPostfix}`;
      column += `.references((): AnyPgColumn => ${modelName}.${relationToFields[0]}, {onDelete: '${deleteAction}'})`;
    }
  }

  return column;
};

const prismaToDrizzleColumn = ({
  field,
  fields,
  enumPostfix,
  modelPostfix,
  attributes,
}: {
  field: UnReadonlyDeep<DMMF.Field>;
  fields: readonly DMMF.Field[];
  enumPostfix: string;
  modelPostfix: string;
  attributes?: Attribute[];
}): string | undefined => {
  const colDbName = s(field.dbName ?? field.name);
  let column = `\t${field.name}: `;

  if (field.kind === 'enum') {
    column += `${field.type}${enumPostfix}('${colDbName}')`;
  } else {
    let defVal;
    let type = field.type;
    const { default: defaultVal } = field;
    let typeAndConfigFromDocs = getFieldTypeAndConfigFromDocs(
      field.documentation
    );
    if (typeAndConfigFromDocs) {
      type = typeAndConfigFromDocs.type;
      defVal = typeAndConfigFromDocs.config ?? '';
    } else if (attributes) {
      const typeAndConfig = getDbSpecialTypeAndConfigStr(attributes);
      if (typeAndConfig) {
        type = typeAndConfig.type;
        defVal = typeAndConfig.config;
      }
    }

    if (
      defVal === undefined &&
      typeof defaultVal === 'object' &&
      'name' in defaultVal
    ) {
      defVal = defaultVal.name;
    }

    const drizzleType = prismaToDrizzleType(type, defVal, field.documentation);
    if (!drizzleType) return undefined;

    column += drizzleType;
  }

  column = addColumnModifiers(field, column, fields, modelPostfix, attributes);

  return column;
};

export const generatePgSchema = (options: GeneratorOptions) => {
  const schemaPath = options.generator.output?.value as string;
  const importsPath =
    'imports' in options.generator.config
      ? getMaybeArrayFirstValue(options.generator.config['imports'])
      : undefined;
  const modelPostfix =
    getMaybeArrayFirstValue(options.generator.config['modelPostfix']) ??
    'Table';
  const enumPostfix =
    getMaybeArrayFirstValue(options.generator.config['enumPostfix']) ?? 'Enum';
  const exportRelations =
    getMaybeArrayFirstValue(options.generator.config['exportRelations']) ===
    'true';

  if (importsPath) {
    typeImportsPath = getRelativePathWithoutExtension(schemaPath, importsPath);
  }

  const config = options.generator.config;
  const optionsKeys = Object.keys(config);
  const fileKeysToGenerate = optionsKeys.filter((key) => key.match(/file\d/));
  const fileConfigsToGenerate = fileKeysToGenerate.map((key) => {
    const index = key.match(/file(\d+)/)?.[1];
    if (!index) throw Error('File index not found');
    return {
      file: getMaybeArrayFirstValue(config[`file${index}`]),
      template: getMaybeArrayFirstValue(config[`template${index}`]),
      typeMapImports: getAllTemplatesFromConfig(
        config,
        `template${index}_typeMapImports`,
        'typeMapImports'
      ),
      content: getAllTemplatesFromConfig(
        config,
        `template${index}_content`,
        'content'
      ),
      importedTypesContent: getAllTemplatesFromConfig(
        config,
        `template${index}_importedTypesContent`,
        'importedTypesContent'
      ),
      importedTypesMap: getAllTemplatesFromConfig(
        config,
        `template${index}_importedTypesMap`,
        'importedTypesMap'
      ),
      fieldsContent: getAllTemplatesFromConfig(
        config,
        `template${index}_fieldsContent`,
        'fieldsContent'
      ),
      fieldsMap: getAllTemplatesFromConfig(
        config,
        `template${index}_fieldsMap`,
        'fieldsMap'
      ),
    };
  });

  const { datamodel } = options.dmmf;
  const { models, enums } = datamodel;
  const modelsIndexes =
    'indexes' in datamodel && (datamodel.indexes as unknown as Index[]);

  const clonedModels = structuredClone(models) as DMMF.Model[];
  const manyToManyModels = extractManyToManyModels(clonedModels);

  const modelsWithImplicit = (
    [...clonedModels, ...manyToManyModels] as UnReadonlyDeep<DMMF.Model>[]
  ).map((model) => ({
    ...model,
    schema: undefined as string | undefined,
  }));

  const prismaSchemaAstBuilder = createPrismaSchemaBuilder(options.datamodel);

  const pgEnums: string[] = [];

  for (const schemaEnum of enums) {
    if (!schemaEnum.values.length) continue;
    const enumDbName = s(schemaEnum.dbName ?? schemaEnum.name);

    const enumAst = prismaSchemaAstBuilder.findByType('enum', {
      name: schemaEnum.name,
    });
    if (!enumAst) {
      throw new Error(`Enum ${schemaEnum.name} not found in schema`);
    }

    const enumSchemaAst = prismaSchemaAstBuilder.findByType('attribute', {
      name: 'schema',
      within: enumAst.enumerators,
    });

    const enumSchema = (
      (enumSchemaAst?.args?.find(({ type }) => type === 'attributeArgument')
        ?.value ?? 'public') as string
    ).replace(/[^a-zA-Z0-9]/g, '');

    let enumMethod = 'pgEnum';

    if (enumSchema !== 'public') {
      enumMethod = `${enumSchema}Schema.enum`;
    } else {
      pgImports.add('pgEnum');
    }

    pgEnums.push(
      `export const ${
        schemaEnum.name
      }${enumPostfix} = ${enumMethod}('${enumDbName}', [${schemaEnum.values
        .map((e) => `'${e.dbName ?? e.name}'`)
        .join(', ')}])`
    );
  }

  const tables: string[] = [];
  const rqb: string[] = [];

  for (const schemaTable of modelsWithImplicit) {
    const drizzleModelName = `${schemaTable.name}${modelPostfix}`;

    const modelAst = prismaSchemaAstBuilder.findByType('model', {
      name: schemaTable.name,
    });
    if (!modelAst) {
      throw new Error(`Model ${schemaTable.name} not found in schema`);
    }

    const tableSchemaAst = prismaSchemaAstBuilder.findByType('attribute', {
      name: 'schema',
      within: modelAst.properties,
    });
    const tableSchema = (() => {
      const schema =
        tableSchemaAst?.kind === 'object' &&
        tableSchemaAst.args[0]?.value.toString().replace(/"/g, '');
      return schema === 'public' ? undefined : (schema as string);
    })();
    const schemaConstantName = tableSchema
      ? registerPgSchema(tableSchema)
      : undefined;
    schemaTable.schema = tableSchema;

    const tableDbName = s(schemaTable.dbName ?? schemaTable.name);

    const columnFields = Object.fromEntries(
      schemaTable.fields
        .map((field) => {
          const fieldAst = prismaSchemaAstBuilder.findByType('field', {
            name: field.name,
            within: modelAst.properties,
          });

          if (!fieldAst) {
            throw new Error(`Model ${modelAst.name} not found in schema`);
          }

          // fix duplicate unique indexes creation
          // if unique index is defined on table for one field we prevent to add `.unique()` modifier to field
          // and instead add unique index to table
          if (
            schemaTable.uniqueIndexes.find(
              ({ fields }) => fields.length === 1 && fields.includes(field.name)
            )
          ) {
            field.isUnique = false;
          }

          return [
            field.name,
            prismaToDrizzleColumn({
              field,
              fields: schemaTable.fields,
              modelPostfix,
              enumPostfix,
              attributes: fieldAst.attributes,
            }),
          ];
        })
        .filter((e) => e[1] !== undefined)
    );

    const indexes: string[] = (modelsIndexes || [])
      .filter(
        ({ model, type }) => model === schemaTable.name && type === 'normal'
      )
      .map(({ dbName, algorithm = 'BTree', fields }) => {
        pgImports.add('index');
        const indexName =
          dbName ??
          (fields.length
            ? `${tableDbName}_${fields.map(({ name }) => name).join('_')}_idx`
            : undefined);
        if (!indexName) return '';
        drizzleImports.add('sql');
        const columns = fields
          .map(
            ({ name, operatorClass }) =>
              `sql\`"${name}"${operatorClass ? ` ${operatorClass}` : ''}\``
          )
          .join(', ');
        return `\t${indexName}: index('${indexName}').using('${algorithm.toLowerCase()}', ${columns})`;
      });

    if (schemaTable.uniqueIndexes.length) {
      pgImports.add('uniqueIndex');

      const uniqueIndexes: (BlockAttribute & { comments: Comment[] })[] = [];
      let prevComments: Comment[] = [];
      modelAst.properties.forEach((prop) => {
        if (prop.type === 'comment') {
          prevComments.push(prop);
          return;
        }
        if (prop.type === 'attribute' && prop.name === 'unique') {
          // eslint-disable-next-line
          // console.log('###543', inspect(prop, { depth: 10 }));

          uniqueIndexes.push({
            ...prop,
            comments: prevComments ?? [],
          });
        }
        prevComments = [];
      });

      const uniques = uniqueIndexes.map(({ name, args, comments }) => {
        const fields = getUniqueIndexAttributeFileds(args);

        if (!fields || !fields.length) throw Error('No fields on unique index');

        const _idxName = getUniqueIndexAttributeName(args) as unknown as string;

        const idxName = s(
          _idxName ?? `${schemaTable.name}_${fields.join('_')}_key`
        );

        const mods = comments.map(({ text }) => getModsFromDocs(text)).flat();

        return `\t${
          name ? idxName : `${idxName.slice(0, idxName.length - 4)}_unique_idx`
        }: uniqueIndex('${idxName}')\n\t\t.on(${fields
          .map((f) => `${schemaTable.name}.${f}`)
          .join(', ')})${mods ? mods.join('') : ''}`;
      });

      indexes.push(...uniques);
    }

    schemaTable.fields.map((field) => {
      const checkConstraints = getCheckConstraintsFromDocs(field);
      if (!checkConstraints || !checkConstraints.length) return;
      pgImports.add('check');
      let uniqueKey = 1;
      checkConstraints.forEach((constraint) => {
        const constraintName = `${schemaTable.dbName}_${
          field.name
        }_check_${uniqueKey++}`.toLowerCase();
        indexes.push(
          `\t${constraintName}: check('${constraintName}', ${constraint})`
        );
      });
    });

    if (schemaTable.primaryKey) {
      pgImports.add('primaryKey');

      const pk = schemaTable.primaryKey!;
      const pkName = s(pk.name ?? `${schemaTable.name}_cpk`);

      const pkField = `\t${pkName}: primaryKey({\n\t\tname: '${pkName}',\n\t\tcolumns: [${pk.fields
        .map((f) => `${schemaTable.name}.${f}`)
        .join(', ')}]\n\t})`;

      indexes.push(pkField);
    }

    const tableConstructorName = schemaConstantName
      ? `${schemaConstantName}.table`
      : 'pgTable';

    const table = `export const ${drizzleModelName} = ${tableConstructorName}('${tableDbName}', {\n${Object.values(
      columnFields
    ).join(',\n')}\n}${
      indexes.length
        ? `, (${schemaTable.name}) => ({\n${indexes.join(',\n')}\n})`
        : ''
    });`;

    tables.push(table);

    const relFields = schemaTable.fields.filter(
      (field) => field.relationToFields && field.relationFromFields
    );

    if (!relFields.length) continue;
    pgTypeImports.add('AnyPgColumn');
    drizzleImports.add('relations');

    const relationArgs = new Set<string>();
    const rqbFields = relFields
      .map((field) => {
        relationArgs.add(field.relationFromFields?.length ? 'one' : 'many');

        const relName = s(field.relationName ?? '');

        const modelName = `${field.type}${modelPostfix}`;

        return `\t${field.name}: ${
          field.relationFromFields?.length
            ? `one(${modelName}, {\n\t\trelationName: '${relName}',\n\t\tfields: [${field.relationFromFields
                .map((e) => `${drizzleModelName}.${e}`)
                .join(', ')}],\n\t\treferences: [${field
                .relationToFields!.map((e) => `${modelName}.${e}`)
                .join(', ')}]\n\t})`
            : `many(${modelName}, {\n\t\trelationName: '${relName}'\n\t})`
        }`;
      })
      .join(',\n');

    const argString = Array.from(relationArgs.values()).join(', ');

    const rqbRelation = `${
      exportRelations ? `export const ${drizzleModelName}Relations = ` : ''
    }relations(${drizzleModelName}, ({ ${argString} }) => ({\n${rqbFields}\n}));`;

    rqb.push(rqbRelation);
  }

  const drizzleImportsArr = Array.from(drizzleImports.values()).sort((a, b) =>
    a.localeCompare(b)
  );
  const drizzleImportsStr = drizzleImportsArr.length
    ? `import { ${drizzleImportsArr.join(', ')} } from '${packages.drizzleOrm}'`
    : undefined;

  const pgImportsArr = Array.from(pgImports.values()).sort((a, b) =>
    a.localeCompare(b)
  );
  const pgImportsStr = pgImportsArr.length
    ? `import { ${pgImportsArr.join(', ')} } from '${packages.pgCore}'`
    : undefined;

  const pgTypeImportsArr = Array.from(pgTypeImports.values()).sort((a, b) =>
    a.localeCompare(b)
  );
  const pgTypeImportsStr = pgTypeImportsArr.length
    ? `import type { ${pgTypeImportsArr.join(', ')} } from '${packages.pgCore}'`
    : undefined;

  let importsStr: string | undefined = [
    drizzleImportsStr,
    pgImportsStr,
    pgTypeImportsStr,
  ]
    .filter((e) => e !== undefined)
    .join('\n');
  if (!importsStr.length) importsStr = undefined;

  const typeImportsStr = typeImportsPath
    ? `import * as imports from '${typeImportsPath}'`
    : '';

  const constantsStr = [...constants.values()].join('\n\n');

  const output = [
    importsStr,
    typeImportsStr,
    constantsStr,
    ...pgEnums,
    ...tables,
    ...rqb,
  ]
    .filter((e) => e !== undefined)
    .join('\n\n');

  const filesToGenerate: FileToGenerate[] = [];

  if (fileConfigsToGenerate.length) {
    fileConfigsToGenerate.forEach((fileConfig) => {
      const file = fileConfig.file;
      const _template = fileConfig.template;
      const _content = fileConfig.content;

      if (!file || !_template || !_content) return;

      const schemaRelativePath = getRelativePathWithoutExtension(
        file,
        schemaPath
      );

      const imports = new Set<string>();
      const fieldTypeImports = new Set<string>();

      const content: Templates = mapValues<string, string, Templates>(
        _content,
        (template) =>
          modelsWithImplicit
            .map((model) => {
              const baseModelName = model.name;
              const modelName = `${baseModelName}${modelPostfix}`;
              imports.add(modelName);

              const localFieldTypesImports: Partial<DMMF.Field>[] = [];

              model.fields.forEach((field) => {
                const specialType = getFieldTypeAndConfigFromDocs(
                  field.documentation
                )?.type;
                if (specialType?.startsWith('imports.')) {
                  const fieldType = specialType.split('imports.')[1]!;
                  localFieldTypesImports.push({ ...field, type: fieldType });
                  fieldTypeImports.add(fieldType);
                }
              });

              const _importedTypesMap = fileConfig.importedTypesMap;
              const importedTypesMap = Object.keys(_importedTypesMap).length
                ? mapValuesFilterTruthy<string, string, Templates>(
                    _importedTypesMap,
                    (template) =>
                      localFieldTypesImports
                        .map((data) =>
                          interpolate(template, data as Record<string, string>)
                        )
                        .join('')
                  )
                : {};

              const _importedTypesContent = fileConfig.importedTypesContent;
              const importedTypesContent =
                Object.keys(_importedTypesContent).length &&
                Object.keys(importedTypesMap).length
                  ? interpolateTemplates(
                      _importedTypesContent,
                      importedTypesMap
                    )
                  : {};

              const _fieldsMap = fileConfig.fieldsMap;
              const fieldsMap = Object.keys(_fieldsMap).length
                ? mapValuesFilterTruthy<string, string, Templates>(
                    _fieldsMap,
                    (template) =>
                      model.fields
                        .map((data) =>
                          interpolate(
                            template,
                            data as unknown as Record<string, string>
                          )
                        )
                        .join('')
                  )
                : {};

              const _fieldsContent = fileConfig.fieldsContent;
              const fieldsContent =
                Object.keys(_fieldsContent).length &&
                Object.keys(fieldsMap).length
                  ? interpolateTemplates(_fieldsContent, fieldsMap)
                  : {};

              return interpolate(template, {
                ...importedTypesContent,
                ...fieldsContent,
                tableSchema: model.schema ?? '',
                tableName: model.dbName ?? '',
                baseModelName,
                modelName,
              });
            })
            .join('\n')
      );

      const _typeMapImports = fileConfig.typeMapImports;
      const typeMapImports = _typeMapImports
        ? mapValues<string, string, Templates>(_typeMapImports, (template) =>
            [...fieldTypeImports]
              .map((fieldType) => interpolate(template, { fieldType }))
              .join('')
          )
        : {};

      const result =
        '// generated by drizzle-prisma-generator\n' +
        interpolate(_template, {
          ...content,
          ...typeMapImports,
          imports: `import {\n  ${[...imports].join(
            ',\n  '
          )},\n} from '${schemaRelativePath}'`,
        });

      filesToGenerate.push({
        file: file,
        content: result,
      });
    });
  }

  return [output, filesToGenerate] as [string, FileToGenerate[]];
};
