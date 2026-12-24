/** Resolves once `done()` holds. For work nothing awaits: a fixed sleep is a guess a loaded machine makes wrong.
 *  Gives up after `ms` without throwing, so the caller's own assertion says what never happened. */
export async function until(done: () => boolean, ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; !done() && Date.now() < end;) await new Promise(r => setTimeout(r, 5));
}
