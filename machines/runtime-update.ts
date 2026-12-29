// The control plane selects one target. Only the runtime knows the platform keys and metadata.
export type RuntimeAsset = { sha256: string; size: number };
export type RuntimeTarget = { commit: string; assets: Record<string, RuntimeAsset>; metadata: object };
export type RuntimeRequest = { action: 'probe' } | { action: 'start' | 'status'; id: string; target: RuntimeTarget };
export type RuntimeResult = { state: 'running' | 'skipped' | 'done' | 'failed' | 'unknown' | 'ready'; message: string };
export type RuntimeUpdater = (
  request: RuntimeRequest,
  download: (sha256: string, file: string) => Promise<void>,
) => Promise<RuntimeResult>;

// A runtime interprets its own release format. The control plane supplies access to the repository and cache.
export type RuntimeSource = {
  name: string;
  repo: string;
  resolve: (
    files: {
      latest: () => Promise<string>;
      read: (tag: string, name: string) => Promise<Buffer>;
      cache: (tag: string, name: string, asset: RuntimeAsset) => Promise<void>;
    },
    to?: string,
  ) => Promise<RuntimeTarget>;
};
