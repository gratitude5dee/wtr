import openNextWorker from "../.open-next/worker.js";

export {
  BucketCachePurge,
  DOQueueHandler,
  DOShardedTagCache,
} from "../.open-next/worker.js";

const worker = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/") {
      url.pathname = "/app/landing";
      request = new Request(url.toString(), request);
    }
    return openNextWorker.fetch(request, env, ctx);
  },
};

export default worker;
