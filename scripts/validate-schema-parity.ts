import fs from "fs";
import path from "path";

interface TableColumnDrift {
  table: string;
  missingInPostgres: string[];
  missingInPglite: string[];
}

interface SchemaParityReport {
  pgliteTables: string[];
  postgresTables: string[];
  missingInPostgres: string[];
  missingInPglite: string[];
  pgliteIndexCount: number;
  postgresIndexCount: number;
  missingIndexesInPostgres: string[];
  missingIndexesInPglite: string[];
  columnDrift: TableColumnDrift[];
}

function readSqlFiles(directoryPath: string): string[] {
  if (!fs.existsSync(directoryPath)) {
    return [];
  }

  return fs
    .readdirSync(directoryPath)
    .filter((file) => file.toLowerCase().endsWith(".sql"))
    .sort()
    .map((file) => fs.readFileSync(path.join(directoryPath, file), "utf8"));
}

function normalizeIdentifier(rawName: string): string {
  const cleaned = rawName
    .replace(/["'`]/g, "")
    .trim()
    .toLowerCase();
  // Strip optional schema prefix like public.
  const dotIdx = cleaned.lastIndexOf(".");
  return dotIdx >= 0 ? cleaned.slice(dotIdx + 1) : cleaned;
}

function stripSqlComments(sql: string): string {
  return sql
    .replace(/--[^\r\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");
}

function normalizeSqlKeywords(sql: string): string {
  return sql
    .replace(/\bCREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+/gi, "CREATE TABLE ")
    .replace(/\bCREATE\s+TABLE\s+/gi, "CREATE TABLE ")
    .replace(/\bALTER\s+TABLE\s+IF\s+EXISTS\s+/gi, "ALTER TABLE ")
    .replace(/\bALTER\s+TABLE\s+/gi, "ALTER TABLE ")
    .replace(/\bADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+/gi, "ADD COLUMN ")
    .replace(/\bADD\s+IF\s+NOT\s+EXISTS\s+/gi, "ADD COLUMN ")
    .replace(/\bADD\s+COLUMN\s+/gi, "ADD COLUMN ")
    .replace(/\bADD\s+(?!(?:CONSTRAINT|PRIMARY|FOREIGN|UNIQUE|CHECK)\b)/gi, "ADD COLUMN ")
    .replace(/\bCREATE\s+UNIQUE\s+INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS\s+/gi, "CREATE INDEX ")
    .replace(/\bCREATE\s+UNIQUE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+/gi, "CREATE INDEX ")
    .replace(/\bCREATE\s+UNIQUE\s+INDEX\s+CONCURRENTLY\s+/gi, "CREATE INDEX ")
    .replace(/\bCREATE\s+UNIQUE\s+INDEX\s+/gi, "CREATE INDEX ")
    .replace(/\bCREATE\s+INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS\s+/gi, "CREATE INDEX ")
    .replace(/\bCREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+/gi, "CREATE INDEX ")
    .replace(/\bCREATE\s+INDEX\s+CONCURRENTLY\s+/gi, "CREATE INDEX ")
    .replace(/\bCREATE\s+INDEX\s+/gi, "CREATE INDEX ");
}

function extractTablesAndColumns(sqlStatements: string[]): Map<string, Set<string>> {
  const schema = new Map<string, Set<string>>();

  for (const rawSql of sqlStatements) {
    const sql = normalizeSqlKeywords(stripSqlComments(rawSql));

    // 1. Parse CREATE TABLE "table" ( ... );
    const createTableRegex = /CREATE TABLE ("?[\w.-]+"?)\s*\(([\s\S]*?)\)\s*;/gi;
    let match: RegExpExecArray | null;
    while ((match = createTableRegex.exec(sql)) !== null) {
      const tableName = normalizeIdentifier(match[1]);
      if (!schema.has(tableName)) {
        schema.set(tableName, new Set<string>());
      }
      const cols = schema.get(tableName)!;

      const bodyLines = match[2].split(/\r?\n/);
      for (const line of bodyLines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (/^(CONSTRAINT|PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CHECK)\b/i.test(trimmed)) {
          continue;
        }
        const colMatch = trimmed.match(/^"?([a-zA-Z_][\w$]*)"?\s+[a-zA-Z]/);
        if (colMatch) {
          cols.add(normalizeIdentifier(colMatch[1]));
        }
      }
    }

    // 2. Parse ALTER TABLE "table" ADD COLUMN "col" <type>
    const alterAddColumnRegex = /ALTER TABLE ("?[\w.-]+"?)\s+ADD COLUMN ("?[a-zA-Z_][\w$]*"?)\s+[a-zA-Z]/gi;
    while ((match = alterAddColumnRegex.exec(sql)) !== null) {
      const tableName = normalizeIdentifier(match[1]);
      const colName = normalizeIdentifier(match[2]);
      if (!schema.has(tableName)) {
        schema.set(tableName, new Set<string>());
      }
      schema.get(tableName)!.add(colName);
    }
  }

  return schema;
}

function extractIndexNames(sqlStatements: string[]): string[] {
  const indexes = new Set<string>();
  const createIndexRegex = /CREATE INDEX ("?[\w.-]+"?)\s+ON\b/gi;

  for (const rawSql of sqlStatements) {
    const sql = normalizeSqlKeywords(stripSqlComments(rawSql));
    let match: RegExpExecArray | null;
    while ((match = createIndexRegex.exec(sql)) !== null) {
      indexes.add(normalizeIdentifier(match[1]));
    }
  }

  return Array.from(indexes).sort();
}

function buildParityReport(
  pgliteMigrationDir: string,
  postgresMigrationDir: string
): SchemaParityReport {
  const pgliteSql = readSqlFiles(pgliteMigrationDir);
  const postgresSql = readSqlFiles(postgresMigrationDir);

  const pgliteSchema = extractTablesAndColumns(pgliteSql);
  const postgresSchema = extractTablesAndColumns(postgresSql);

  const pgliteTables = Array.from(pgliteSchema.keys()).sort();
  const postgresTables = Array.from(postgresSchema.keys()).sort();

  const missingInPostgres = pgliteTables.filter((table) => !postgresSchema.has(table));
  const missingInPglite = postgresTables.filter((table) => !pgliteSchema.has(table));

  const columnDrift: TableColumnDrift[] = [];
  for (const table of pgliteTables) {
    if (!postgresSchema.has(table)) continue;
    const pglCols = pgliteSchema.get(table)!;
    const pgCols = postgresSchema.get(table)!;

    const colMissingInPg = Array.from(pglCols)
      .filter((col) => !pgCols.has(col))
      .sort();
    const colMissingInPgl = Array.from(pgCols)
      .filter((col) => !pglCols.has(col))
      .sort();

    if (colMissingInPg.length > 0 || colMissingInPgl.length > 0) {
      columnDrift.push({
        table,
        missingInPostgres: colMissingInPg,
        missingInPglite: colMissingInPgl,
      });
    }
  }

  const pgliteIndexes = extractIndexNames(pgliteSql);
  const postgresIndexes = extractIndexNames(postgresSql);
  const pgliteIndexSet = new Set(pgliteIndexes);
  const postgresIndexSet = new Set(postgresIndexes);

  const missingIndexesInPostgres = pgliteIndexes.filter((idx) => !postgresIndexSet.has(idx));
  const missingIndexesInPglite = postgresIndexes.filter((idx) => !pgliteIndexSet.has(idx));

  return {
    pgliteTables,
    postgresTables,
    missingInPostgres,
    missingInPglite,
    pgliteIndexCount: pgliteIndexes.length,
    postgresIndexCount: postgresIndexes.length,
    missingIndexesInPostgres,
    missingIndexesInPglite,
    columnDrift,
  };
}

function hasAnyDrift(report: SchemaParityReport): boolean {
  return (
    report.missingInPostgres.length > 0 ||
    report.missingInPglite.length > 0 ||
    report.columnDrift.length > 0 ||
    report.missingIndexesInPostgres.length > 0 ||
    report.missingIndexesInPglite.length > 0
  );
}

function printReport(report: SchemaParityReport): void {
  const summary = {
    pgliteTableCount: report.pgliteTables.length,
    postgresTableCount: report.postgresTables.length,
    missingInPostgres: report.missingInPostgres.length,
    missingInPglite: report.missingInPglite.length,
    columnDriftTables: report.columnDrift.length,
    pgliteIndexCount: report.pgliteIndexCount,
    postgresIndexCount: report.postgresIndexCount,
    missingIndexesInPostgres: report.missingIndexesInPostgres.length,
    missingIndexesInPglite: report.missingIndexesInPglite.length,
    parityOk: !hasAnyDrift(report),
  };

  console.log(JSON.stringify({ summary, report }, null, 2));
}

function shouldFail(report: SchemaParityReport): boolean {
  // Strict by default (CI gate); opt-out only when explicitly set to 'false'
  const strictMode = process.env.SCHEMA_PARITY_STRICT !== "false";
  if (!strictMode) {
    return false;
  }
  return hasAnyDrift(report);
}

function main(): void {
  const pgliteMigrationDir = path.resolve("server/migrations/pglite");
  const postgresMigrationDir = path.resolve("server/migrations/postgres");

  const report = buildParityReport(pgliteMigrationDir, postgresMigrationDir);
  printReport(report);

  if (shouldFail(report)) {
    console.error("Schema parity check FAILED: drift detected between pglite and postgres migrations.");
    process.exitCode = 1;
  }
}

main();
