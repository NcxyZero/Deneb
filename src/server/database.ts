import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { Database, SqlValue } from "../sdk.ts";

// One SQLite file (Node's built-in SQLite). Deneb has one for itself (data/deneb.sqlite) and one per module
// (data/db/<id>.sqlite): a module cannot touch keys, sessions or another module's tables by accident.

const MAX_STATEMENTS = 500; // prepared statements kept per database

export class SqliteDatabase implements Database {
  readonly path: string;
  private readonly connection: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private depth = 0;

  constructor(path: string) {
    this.path = path;
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.connection = new DatabaseSync(path);
    // WAL + NORMAL: a crash of the process loses nothing; a power cut may lose the last moments but never corrupts
    this.connection.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  }

  private prepare(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      if (this.statements.size >= MAX_STATEMENTS) this.statements.clear();
      statement = this.connection.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  exec(sql: string): void {
    this.connection.exec(sql);
  }

  run(sql: string, ...values: SqlValue[]): number {
    return Number(this.prepare(sql).run(...values).changes);
  }

  get<Row = Record<string, unknown>>(sql: string, ...values: SqlValue[]): Row | undefined {
    return this.prepare(sql).get(...values) as Row | undefined;
  }

  all<Row = Record<string, unknown>>(sql: string, ...values: SqlValue[]): Row[] {
    return this.prepare(sql).all(...values) as Row[];
  }

  transaction<Result>(work: () => Result): Result {
    const outer = this.depth === 0;
    const savepoint = `nested_${this.depth}`;
    this.connection.exec(outer ? "BEGIN IMMEDIATE" : `SAVEPOINT ${savepoint}`);
    this.depth += 1;
    try {
      const result = work();
      if (typeof (result as { then?: unknown } | null | undefined)?.then === "function") {
        // (the promise would go on after the rollback below; its own error must not end the process)
        (result as unknown as Promise<unknown>).then(undefined, () => undefined);
        throw new Error("a transaction must be synchronous (its work returned a promise)");
      }
      this.connection.exec(outer ? "COMMIT" : `RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      // (SQLite may have rolled back on its own, for example when the disk is full)
      if (this.connection.isTransaction) this.connection.exec(outer ? "ROLLBACK" : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
      throw error;
    } finally {
      this.depth -= 1;
    }
  }

  // how many migrations this database has had (0: it is new)
  get version(): number {
    return Number(this.get<{ user_version: number }>("PRAGMA user_version")?.user_version ?? 0);
  }

  // runs the scripts this database has not had yet
  migrate(migrations: readonly string[]): void {
    const done = this.version;
    if (done > migrations.length) {
      throw new Error(`the database ${this.path} is from a newer version (${done} migrations, this one knows ${migrations.length})`);
    }
    for (let index = done; index < migrations.length; index += 1) {
      this.transaction(() => {
        this.connection.exec(migrations[index]!);
        this.connection.exec(`PRAGMA user_version = ${index + 1}`);
      });
    }
  }

  // a consistent copy while the database is in use
  backupTo(path: string): void {
    mkdirSync(dirname(path), { recursive: true });
    this.prepare("VACUUM INTO ?").run(path);
  }

  close(): void {
    this.statements.clear();
    if (this.connection.isOpen) this.connection.close();
  }
}
