// A body's worker asking the main thread something it must have an answer to before it can go on: the
// source of a module it is loading (worker-boot.js), and a permission snapshot queried by a synchronous fs
// call. The worker blocks on a flag in shared memory until the main thread has posted the answer and raised
// it, then takes the answer off the port synchronously. The main thread is never blocked by a worker, so
// this cannot deadlock.
//
// Plain JavaScript, because the loader that strips TypeScript in a worker is built from it.
import { workerData, receiveMessageOnPort } from 'node:worker_threads';

const { sab, port } = workerData;
const flag = new Int32Array(sab, 4, 1);
// Only ever read synchronously, so it must not keep the worker alive.
port.unref();

/** Send `message` and wait for the answer; throws what the main thread answered with as an error. */
export function syncRequest(message) {
  Atomics.store(flag, 0, 0);
  port.postMessage(message);
  Atomics.wait(flag, 0, 0);
  const got = receiveMessageOnPort(port);
  if (got === undefined) throw new Error('function-runner-node: the main thread raised the flag with no answer.');
  if (got.message.error !== undefined) throw new Error(got.message.error);
  return got.message.value;
}
