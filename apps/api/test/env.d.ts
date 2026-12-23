declare namespace Cloudflare {
  interface Env {
    SHARD: DurableObjectNamespace;
    SYSTEM: DurableObjectNamespace;
    SCRATCH: DurableObjectNamespace;
    EMBER_FILES: R2Bucket;
  }
}
