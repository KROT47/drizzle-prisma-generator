const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const { getTableConfig, PgDialect } = require('@metamorph/drizzle-orm/pg-core');
const { sql } = require('@metamorph/drizzle-orm');
const ts = require('typescript');

/** @param {string} indexes */
function generateIndexes(indexes) {
	const directory = mkdtempSync(path.join(tmpdir(), 'drizzle-indexes-'));
	const schemaPath = path.join(directory, 'schema.prisma');
	const outputPath = path.join(directory, 'schema.ts');
	const generatorPath = path.resolve(__dirname, '../dist/index.js');

	try {
		writeFileSync(
			schemaPath,
			`
generator drizzle {
  provider = ${JSON.stringify(`node "${generatorPath}"`)}
  output = ${JSON.stringify(outputPath)}
}
datasource db {
  provider = "postgresql"
  url = "postgresql://test:test@localhost:5432/test"
}
model KitchenPrinter {
  id Int @id
  printerId String
  warehouseId String
  label String
  ${indexes}
  @@map("printers")
}
`,
		);

		const generated = spawnSync(process.execPath, [
			require.resolve('prisma'),
			'generate',
			'--schema',
			schemaPath,
		], {
			encoding: 'utf8',
			env: { ...process.env, PRISMA_HIDE_UPDATE_MESSAGE: '1' },
		});
		assert.equal(generated.status, 0, generated.stdout + generated.stderr);

		const { outputText } = ts.transpileModule(readFileSync(outputPath, 'utf8'), {
			compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
		});
		/** @type {{ exports: { KitchenPrinterTable?: import('@metamorph/drizzle-orm/pg-core').PgTable } }} */
		const generatedModule = { exports: {} };
		runInNewContext(outputText, {
			exports: generatedModule.exports,
			module: generatedModule,
			require,
		}, { filename: outputPath });

		const dialect = new PgDialect();
		const table = generatedModule.exports.KitchenPrinterTable;
		assert.ok(table);
		return getTableConfig(table).indexes.map(({ config }) => ({
			name: config.name,
			method: config.method,
			columns: config.columns.map((column) => dialect.sqlToQuery(sql`${column}`).sql),
		}));
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

test('generates distinct composite indexes with all columns in order', () => {
	assert.deepEqual(
		generateIndexes(`
    @@index([printerId, warehouseId])
    @@index([printerId, label])
  `),
		[
			{ name: 'printers_printerId_warehouseId_idx', method: 'btree', columns: ['"printerId"', '"warehouseId"'] },
			{ name: 'printers_printerId_label_idx', method: 'btree', columns: ['"printerId"', '"label"'] },
		],
	);
});

test('preserves an explicitly mapped composite index name', () => {
	assert.deepEqual(generateIndexes('@@index([printerId, warehouseId], map: "printer_warehouse_lookup")'), [
		{ name: 'printer_warehouse_lookup', method: 'btree', columns: ['"printerId"', '"warehouseId"'] },
	]);
});

test('preserves single-column index names, methods, and operator classes', () => {
	assert.deepEqual(
		generateIndexes(`
    @@index([printerId])
    @@index([label(ops: raw("gin_trgm_ops"))], type: Gin, map: "printer_label_search_idx")
  `),
		[
			{ name: 'printers_printerId_idx', method: 'btree', columns: ['"printerId"'] },
			{ name: 'printer_label_search_idx', method: 'gin', columns: ['"label" gin_trgm_ops'] },
		],
	);
});
