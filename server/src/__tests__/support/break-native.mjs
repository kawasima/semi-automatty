// `node --import` this file to make node-pty fail to load, as a binary built
// for another Node.js ABI would.
import { register } from 'node:module';

register('data:text/javascript,' + encodeURIComponent(`
export async function resolve(specifier, context, next) {
  if (specifier === 'node-pty') throw new Error('simulated: node-pty was built for another Node.js');
  return next(specifier, context);
}
`));
