export interface ImportedCopy { package: string; dir: string; version: string; importer: string; redirected: boolean }

export function packageOf(file: string, name?: string): { dir: string; name: string; version: string } | undefined;
export function startImportRecord(hostDirs: Record<string, string>): void;
export function recordImport(name: string, file: string, parentURL: string | undefined, redirected: boolean): void;

/** Every import of plugin-api or core that was given, or redirected from, a copy other than the host's;
 *  undefined where the module hooks are not registered, since nothing records imports there. */
export function importedCopies(): ImportedCopy[] | undefined;
