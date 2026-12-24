export declare function setHostAnchor(url: string | undefined): void;
export declare function setFetchTimeout(ms: number): void;
export declare function hostAnchor(): string | undefined;
export declare function isFetched(url: unknown): boolean;
export declare function cacheLocation(fileUrl: unknown): { dotPlugins: string; hostDir: string; host: string; rel: string } | undefined;
export declare function resolveFetched(specifier: string, parent: string | undefined): Promise<string | undefined>;
export declare function resolveFetchedSync(specifier: string, parent: string | undefined): string | undefined;
export declare function bareAnchor(parent: unknown): string | undefined;
export declare function loadStored(url: string): string | undefined;
