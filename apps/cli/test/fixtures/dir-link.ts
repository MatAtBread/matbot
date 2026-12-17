// A directory link any user can make: a junction on Windows, where a symlink needs an administrator or
// developer mode. Node ignores the type everywhere else.
export const DIR_LINK: 'junction' | 'dir' = process.platform === 'win32' ? 'junction' : 'dir';
