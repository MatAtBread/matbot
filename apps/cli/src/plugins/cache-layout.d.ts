export declare function mirrorPath(url: string, dotPlugins: string): string;
export declare function hostDirName(host: string): string;
export declare function hostOfDirName(name: string): string;
export declare function hostDirOf(url: string, dotPlugins: string): string;
export declare function mirroredFile(url: string, dotPlugins: string): string | undefined;
export declare function candidatesFor(url: string): string[];
export declare function schemeFor(hostDir: string): string;
export declare function recordOrigin(dotPlugins: string, url: string): Promise<void>;
