const drizzleOrm = '@metamorph/drizzle-orm';

export const packages = {
  drizzleOrm,
  pgCore: `${drizzleOrm}/pg-core`,
  mysqlCore: `${drizzleOrm}/mysql-core`,
  sqliteCore: `${drizzleOrm}/sqlite-core`,
} as const;
