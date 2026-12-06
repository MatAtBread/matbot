// Stands in for a package the user granted a body: a real module file, loaded in the body's worker. The
// host-only tests hand it to a body as `node:os`, through a module wrapper (the only way to put a file of
// one's choosing in front of a body without installing it).

export const compile = (src: string): unknown => new Function(src);
export const callBack = (cb: () => unknown): unknown => cb();
export const later = (cb: () => unknown): Promise<unknown> =>
  new Promise((res, rej) => setTimeout(() => { try { res(cb()); } catch (e) { rej(e); } }, 1));

export function asPackage(): unknown {
  return { compile, callBack, later };
}
