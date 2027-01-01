export type Recipe = { v: 1; steps: readonly (readonly unknown[])[] };
type Imports = { typeOnly?: boolean; external?: boolean };
type Named = { name?: string; kind?: string };
type Cycles = {
    groups?: Readonly<Record<string, string>>;
    owners?: Readonly<Record<string, string>>;
    self?: boolean;
    details?: boolean;
};

export interface QueryBuilder {
    repositoryFiles(pattern?: string): QueryBuilder;
    files(pattern?: string | readonly string[] | { glob?: string; kind?: string; crate?: string }): QueryBuilder;
    packages(options?: Named & { glob?: string }): QueryBuilder;
    declarations(options?: Named & { qualifiedName?: string; exported?: boolean }): QueryBuilder;
    valueExports(type: { file: string; name: string }): QueryBuilder;
    listEntries(selector: string | { rust: 'mod' }): QueryBuilder;
    extensions(options?: Named): QueryBuilder;
    members(options?: { name?: string }): QueryBuilder;
    sites(options?: object): QueryBuilder;
    targets(options?: object): QueryBuilder;
    sources(options?: object): QueryBuilder;
    imports(options?: Imports): QueryBuilder;
    links(): QueryBuilder;
    importedBy(options?: Imports): QueryBuilder;
    reachable(options?: Imports): QueryBuilder;
    cycles(options?: Cycles): QueryBuilder;
    heritage(kind: 'extends' | 'implements'): QueryBuilder;
    container(): QueryBuilder;
    dependencies(options?: { external?: boolean }): QueryBuilder;
    where(options: object): QueryBuilder;
    attach(options: { kind: string; table?: string; as: string }): QueryBuilder;
    provider(name: string): QueryBuilder;
    join(kind: 'head-file' | 'declaration'): QueryBuilder;
    orderBy(options: { attr: string; direction: 'asc' | 'desc' }): QueryBuilder;
    text(terms: readonly string[]): QueryBuilder;
    limit(count: number): QueryBuilder;
    toJSON(): Recipe;
}
export declare function query(): QueryBuilder;
export declare function fromJSON(recipe: Recipe): QueryBuilder;
