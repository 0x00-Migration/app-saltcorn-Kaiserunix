declare module "bun:sqlite" {
  export interface Statement {
    all(...params: any[]): any[];
    get(...params: any[]): any;
    run(...params: any[]): any;
    finalize(): void;
  }
  export class Database {
    constructor(
      filename?: string,
      options?: number | { readonly?: boolean; create?: boolean; readwrite?: boolean; safeIntegers?: boolean; strict?: boolean }
    );
    query(sql: string): Statement;
    prepare(sql: string): Statement;
    exec(sql: string): void;
    run(sql: string, ...params: any[]): any;
    close(throwOnError?: boolean): void;
  }
}
